// Checkout: validates the form, creates the order and opens Razorpay.
// The browser never marks an order as paid. Only the Razorpay webhook does that.
(function () {
  "use strict";

  var RAZORPAY_SRC = "https://checkout.razorpay.com/v1/checkout.js";
  var TRACK_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
  var TRACK_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid"];
  var SUPPORT_WA_TEXT = "+91 73063 38097";
  var SUPPORT_WA_URL = "https://wa.me/917306338097";

  // Same rules and wording as api/create-order.js.
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var EMAIL_BLOCKED_RE = /[,;<>"'\u2018\u2019\u201c\u201d]/;
  var PHONE_RE = /^(?:\+91|91|0)?([6-9]\d{9})$/;
  var MSG = {
    name: "Please enter your name (2 to 80 characters).",
    email: "Please enter a valid email address.",
    confirmEmail: "The two email addresses do not match.",
    phone: "Please enter a valid Indian mobile number."
  };
  var GENERIC_ERROR = "Something went wrong. Please try again.";
  var NETWORK_ERROR = "Could not connect. Please check your internet and try again.";
  var RZP_LOAD_ERROR = "The payment window could not load. Please check your internet, turn off any ad blocker for this page and try again.";
  var DISMISSED = "Payment not completed. You can try again.";
  var MAYBE_PAID = "If you have already paid, check your email for the course link. Please don't pay again.";

  var form = document.getElementById("checkout-form");
  if (!form) return;
  var area = document.getElementById("checkout-area");
  var btn = document.getElementById("pay-btn");
  var btnLabel = document.getElementById("pay-label");
  var formErr = document.getElementById("form-err");
  var fields = {
    name: document.getElementById("f-name"),
    phone: document.getElementById("f-phone"),
    email: document.getElementById("f-email"),
    confirmEmail: document.getElementById("f-confirm")
  };
  var consent = document.getElementById("f-consent");
  var trap = document.getElementById("f-x7q"); // hidden spam trap: the odd name keeps browser autofill away
  var payLabel = btnLabel.textContent;

  // Inside the Instagram and Facebook apps, Razorpay may leave this page to take the payment.
  // It then returns through /api/payment-return.
  var IN_APP = /Instagram|FBAN|FBAV|FB_IAB/.test(navigator.userAgent);
  var SAVED_KEY = "zx_payment";

  var busy = false;
  var lastOrder = null; // { key, data } of the last order created, reused if details do not change

  // ---------- Razorpay script ----------
  var rzpPromise = null;
  function loadRazorpay() {
    if (window.Razorpay) return Promise.resolve();
    if (rzpPromise) return rzpPromise;
    rzpPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = RAZORPAY_SRC;
      s.async = true;
      s.onload = function () { window.Razorpay ? resolve() : reject(new Error("no Razorpay")); };
      s.onerror = function () { reject(new Error("load failed")); };
      document.head.appendChild(s);
    }).catch(function (err) {
      rzpPromise = null; // allow another try
      throw err;
    });
    return rzpPromise;
  }
  loadRazorpay().catch(function () { /* shown again on submit if still failing */ });

  // ---------- helpers ----------
  function str(v) { return typeof v === "string" ? v.trim() : ""; }

  function normalizePhone(raw) {
    var m = str(raw).replace(/[\s-]/g, "").match(PHONE_RE);
    return m ? "+91" + m[1] : null;
  }

  function readCookie(name) {
    var parts = document.cookie ? document.cookie.split("; ") : [];
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (parts[i].slice(0, eq) === name) {
        try { return decodeURIComponent(parts[i].slice(eq + 1)); } catch (e) { return parts[i].slice(eq + 1); }
      }
    }
    return "";
  }

  function readTracking() {
    var out = {};
    try {
      var saved = JSON.parse(localStorage.getItem("zx_track") || "null");
      if (saved && saved.values && Date.now() - saved.savedAt < TRACK_MAX_AGE) {
        TRACK_KEYS.forEach(function (k) { if (typeof saved.values[k] === "string") out[k] = saved.values[k]; });
        if (out.fbclid) out.fbclidAt = saved.fbclidAt || saved.savedAt; // the server builds fbc with it when there is no _fbc cookie
      }
    } catch (e) { /* storage blocked or bad data: ignore */ }
    var fbp = readCookie("_fbp"), fbc = readCookie("_fbc");
    if (fbp) out.fbp = fbp;
    if (fbc) out.fbc = fbc;
    return out;
  }

  function setFieldError(field, message) {
    var input = fields[field];
    var err = document.getElementById("e-" + field);
    if (!input || !err) return;
    err.textContent = message || "";
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }

  function clearErrors() {
    Object.keys(fields).forEach(function (f) { setFieldError(f, ""); });
    formErr.textContent = "";
  }

  function setBusy(on) {
    busy = on;
    btn.disabled = on;
    btnLabel.textContent = on ? "Please wait..." : payLabel;
  }

  // Returns { value } or { errors: {field: message} }, checking every field.
  function validate() {
    var errors = {};
    var name = str(fields.name.value);
    if (name.length < 2 || name.length > 80) errors.name = MSG.name;

    var phone = normalizePhone(fields.phone.value);
    if (!phone) errors.phone = MSG.phone;

    var email = str(fields.email.value).toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email) || EMAIL_BLOCKED_RE.test(email)) errors.email = MSG.email;
    else if (email !== str(fields.confirmEmail.value).toLowerCase()) errors.confirmEmail = MSG.confirmEmail;

    if (Object.keys(errors).length) return { errors: errors };
    return { value: { name: name, email: email, phone: phone, whatsappConsent: consent.checked } };
  }

  function showErrors(errors) {
    var order = ["name", "phone", "email", "confirmEmail"];
    var first = null;
    order.forEach(function (f) {
      if (errors[f]) { setFieldError(f, errors[f]); if (!first) first = f; }
    });
    if (first) fields[first].focus();
  }

  // ---------- success ----------
  function el(tag, text) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function showSuccess(email) {
    var wrap = el("div");
    wrap.className = "done";
    wrap.setAttribute("role", "status");

    var icon = el("span");
    icon.className = "ic";
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.500 4.500 4.500L19.500 7"/></svg>';

    var h = el("h2", "Payment successful");
    h.tabIndex = -1;

    var p1 = el("p");
    p1.appendChild(document.createTextNode("We are sending your course folder link to "));
    p1.appendChild(el("b", email)); // email inserted as text, never as HTML
    p1.appendChild(document.createTextNode(". It normally arrives within a few minutes. Check your inbox and spam folder."));

    var p2 = el("p");
    p2.appendChild(document.createTextNode("Wrong email or no link within 1 hour? WhatsApp us at "));
    var a = el("a", SUPPORT_WA_TEXT);
    a.href = SUPPORT_WA_URL;
    a.target = "_blank";
    a.rel = "noopener";
    p2.appendChild(a);
    p2.appendChild(document.createTextNode("."));

    wrap.appendChild(icon);
    wrap.appendChild(h);
    wrap.appendChild(p1);
    wrap.appendChild(p2);

    area.replaceChildren(wrap);
    h.focus();
    var card = area.closest(".co-card");
    // html has scroll-padding-top, so this lands below the sticky bar.
    if (card && card.getBoundingClientRect().top < 80) card.scrollIntoView({ block: "start" });
  }

  // Sends one Meta Pixel event through track.js. Only the order ID, amount and key ID are passed,
  // never the buyer's details. A blocked or broken tracker must not affect the payment.
  function track(event, data) {
    try {
      window.zxTrack[event]({ orderId: data.orderId, amount: data.amount, keyId: data.keyId });
    } catch (e) { /* ignore */ }
  }

  // ---------- in-app browsers: keep the order while the buyer is on Razorpay's page ----------
  function savePayment(data) {
    try {
      sessionStorage.setItem(SAVED_KEY, JSON.stringify({
        orderId: data.orderId, amount: data.amount, keyId: data.keyId,
        name: data.name, email: data.email, phone: data.phone, consent: consent.checked
      }));
    } catch (e) { /* storage blocked: ignore */ }
  }

  function readPayment() {
    try { return JSON.parse(sessionStorage.getItem(SAVED_KEY) || "null"); } catch (e) { return null; }
  }

  function clearPayment() {
    try { sessionStorage.removeItem(SAVED_KEY); } catch (e) { /* storage blocked: ignore */ }
  }

  // Handles /checkout?payment=success&order=... and /checkout?payment=failed from /api/payment-return.
  // The link alone proves nothing: success is shown only for the order this tab saved.
  function handleReturn() {
    var params = new URLSearchParams(location.search);
    var payment = params.get("payment");
    var orderId = params.get("order");
    if (payment !== "success" && payment !== "failed") return;

    params.delete("payment");
    params.delete("order");
    var rest = params.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + location.hash);

    var saved = readPayment();
    if (payment === "success") {
      if (!saved || !saved.orderId || saved.orderId !== orderId) {
        showFormMessage(MAYBE_PAID); // no Purchase event: this tab cannot tell which order was paid
        return;
      }
      clearPayment();
      showSuccess(saved.email);
      track("purchase", saved);
      return;
    }

    if (saved) {
      fields.name.value = str(saved.name);
      fields.phone.value = str(saved.phone).replace(/^\+91/, ""); // the field already shows +91
      fields.email.value = str(saved.email);
      fields.confirmEmail.value = str(saved.email);
      consent.checked = saved.consent === true;
    }
    showFormMessage(DISMISSED);
  }

  function showFormMessage(message) {
    formErr.textContent = message;
    formErr.scrollIntoView({ block: "center" }); // it is below the order summary on phones
  }

  // ---------- Razorpay ----------
  function openPayment(data) {
    var options = {
      key: data.keyId,
      order_id: data.orderId,
      amount: data.amount,
      currency: data.currency,
      name: "Zyvex Tech",
      description: "AI Video Editing With Claude",
      image: "https://build.zyvextech.co/img/logo-icon.png",
      prefill: { name: data.name, email: data.email, contact: data.phone },
      theme: { color: "#024437" },
      handler: function () {
        lastOrder = null;
        if (IN_APP) clearPayment();
        showSuccess(data.email);
        track("purchase", data);
      },
      modal: {
        ondismiss: function () {
          setBusy(false);
          formErr.textContent = DISMISSED;
        }
      }
    };
    if (IN_APP) {
      options.callback_url = location.origin + "/api/payment-return";
      options.redirect = true;
      savePayment(data);
    }
    var rzp = new window.Razorpay(options);
    rzp.open();
    track("initiateCheckout", data);
  }

  async function createOrder(details) {
    var body = Object.assign({}, details, { confirmEmail: str(fields.confirmEmail.value), x7q: trap.value }, readTracking());
    var res;
    try {
      res = await fetch("/api/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
    } catch (e) {
      return { error: NETWORK_ERROR };
    }
    var data = null;
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (res.ok && data && data.orderId) return { data: data };
    if (res.status === 400 && data && data.field && fields[data.field]) {
      return { fieldError: { field: data.field, message: data.error || GENERIC_ERROR } };
    }
    return { error: (data && typeof data.error === "string" && data.error) || GENERIC_ERROR };
  }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    if (busy) return;
    clearErrors();

    var checked = validate();
    if (checked.errors) { showErrors(checked.errors); return; }
    var details = checked.value;
    var key = JSON.stringify(details);

    setBusy(true);

    try {
      await loadRazorpay();
    } catch (err) {
      setBusy(false);
      formErr.textContent = RZP_LOAD_ERROR;
      return;
    }

    var data;
    if (lastOrder && lastOrder.key === key) {
      data = lastOrder.data; // same details: reuse the same order
    } else {
      var result = await createOrder(details);
      if (result.fieldError) {
        setBusy(false);
        var fe = {}; fe[result.fieldError.field] = result.fieldError.message;
        showErrors(fe);
        return;
      }
      if (result.error) {
        setBusy(false);
        formErr.textContent = result.error;
        return;
      }
      data = result.data;
      lastOrder = { key: key, data: data };
    }

    try {
      openPayment(data);
    } catch (err) {
      setBusy(false);
      formErr.textContent = RZP_LOAD_ERROR;
    }
  });

  // Clear a field's error as soon as the buyer edits it.
  Object.keys(fields).forEach(function (f) {
    fields[f].addEventListener("input", function () {
      if (fields[f].getAttribute("aria-invalid") === "true") setFieldError(f, "");
    });
  });

  // Back from Razorpay's page can restore this page as it was, with the button still on "Please wait...".
  if (IN_APP) {
    window.addEventListener("pageshow", function (e) {
      if (!e.persisted || !busy) return;
      setBusy(false);
      formErr.textContent = DISMISSED;
    });
  }

  try { handleReturn(); } catch (e) { /* the form still works */ }
})();
