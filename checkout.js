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
  var OFFER_ENDED = "This offer has ended. The price is now ₹799."; // same wording as api/create-order.js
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
  var trap = document.getElementById("f-x7q"); // hidden spam trap: the odd name keeps browser autofill away
  var payLabel = btnLabel.textContent;
  var normalPayLabel = payLabel;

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

  // ---------- private offer (/checkout?offer=...) ----------
  // The server decides the price and the end time. This part only shows them.
  var OFFER_KEY = "zx_offer"; // written by the small script in checkout.html
  var OFFER_EXTRA_MS = 10 * 60 * 1000; // time to finish in a Razorpay window that was opened before the offer ended
  var offerRow = document.getElementById("offer-row");
  var offerTime = document.getElementById("offer-time");
  var offerLeft = document.getElementById("offer-left");
  var offerEnded = document.getElementById("offer-ended"); // in the price card, in the place of the countdown
  var offerNote = document.getElementById("offer-note"); // near the Pay button, only after tapping Pay
  var total = document.getElementById("total");
  var normalTotal = total.textContent;
  var offerToken = readOfferToken(); // "" without an offer link, and once the offer has ended
  var offer = null; // { endsAt, timer } while the server says the offer is valid
  var offerCheck = null;

  function readOfferToken() {
    var token = window.zxOffer;
    delete window.zxOffer;
    if (typeof token === "string") return token || "none"; // an empty offer= is an invalid link too
    try { return sessionStorage.getItem(OFFER_KEY) || ""; } catch (e) { return ""; }
  }

  function setPayLabel(text) {
    payLabel = text;
    if (!busy) btnLabel.textContent = text;
  }

  function showOfferPrice(paise) {
    var price = "₹" + paise / 100;
    offerRow.hidden = false;
    total.textContent = price;
    setPayLabel("PAY " + price);
  }

  function forgetOffer() {
    if (offer) clearInterval(offer.timer);
    offer = null;
    offerToken = "";
    offerTime.hidden = true;
    try { sessionStorage.removeItem(OFFER_KEY); } catch (e) { /* storage blocked: ignore */ }
  }

  function endOffer() {
    forgetOffer();
    offerRow.hidden = true;
    total.textContent = normalTotal;
    setPayLabel(normalPayLabel);
    offerEnded.textContent = OFFER_ENDED;
  }

  // The buyer tapped Pay, but the offer had ended: nothing was charged, so say why next to the button too.
  function stopEndedOffer() {
    setBusy(false);
    offerNote.textContent = OFFER_ENDED;
  }

  function tickOffer() {
    if (!offer) return;
    var left = Math.ceil((offer.endsAt - Date.now()) / 1000);
    if (left <= 0) { endOffer(); return; }
    var two = function (n) { return (n < 10 ? "0" : "") + n; };
    offerLeft.textContent = Math.floor(left / 3600) + ":" + two(Math.floor(left / 60) % 60) + ":" + two(left % 60);
  }

  // Asks the server about the offer. Afterwards offer is set (valid) or offerToken is empty (ended).
  // When the server could not be reached, neither has changed and the next submit asks again.
  async function askOffer() {
    try {
      var res = await fetch("/api/check-offer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: offerToken })
      });
      if (!res.ok) return;
      var data = await res.json();
      if (data.valid !== true) { endOffer(); return; }
      // The server's clock, so a phone with the wrong time still shows the right countdown.
      var serverNow = Date.parse(res.headers.get("date"));
      var skew = serverNow ? serverNow - Date.now() : 0;
      offer = { endsAt: Date.parse(data.expiresAt) - skew, timer: setInterval(tickOffer, 1000) };
      showOfferPrice(data.price);
      offerTime.hidden = false;
      tickOffer();
    } catch (e) { /* no connection */ }
  }

  function checkOffer() {
    if (!offerCheck) offerCheck = askOffer().then(function () { offerCheck = null; });
    return offerCheck;
  }

  // After paying with an offer the summary keeps the price that was paid, without the countdown.
  function showPaidOffer(data) {
    if (!data.offerEndsAt) return;
    forgetOffer();
    offerEnded.textContent = ""; // it can have ended while Razorpay was open
    showOfferPrice(data.amount);
  }

  // After Razorpay says an offer payment worked, the server decides whether the offer still counted.
  // Success is shown only when the server says so.
  async function confirmOffer(data, response) {
    var result = "";
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, 15000);
    try {
      var res = await fetch("/api/payment-return", {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new URLSearchParams({
          razorpay_order_id: response.razorpay_order_id,
          razorpay_payment_id: response.razorpay_payment_id,
          razorpay_signature: response.razorpay_signature
        }),
        signal: stop.signal
      });
      result = (await res.json()).result;
    } catch (e) { /* no answer: not confirmed */ }
    clearTimeout(timer);
    showPaidOffer(data);
    if (result !== "success") { showNotConfirmed(); return; }
    showSuccess(data.email);
    track("purchase", data);
  }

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
    offerNote.textContent = "";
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
    // The notice under the number is always shown, so a number entered here counts as a yes.
    return { value: { name: name, email: email, phone: phone, whatsappConsent: true } };
  }

  function showErrors(errors) {
    var order = ["name", "phone", "email", "confirmEmail"];
    var first = null;
    order.forEach(function (f) {
      if (errors[f]) { setFieldError(f, errors[f]); if (!first) first = f; }
    });
    if (first) fields[first].focus();
  }

  // ---------- WhatsApp reminder for someone who never taps Pay ----------
  // The server has the name and number only while both are valid.
  // Nothing here waits, shows a message or can stop the payment.
  var LEAD_KEY = "zx_lead";
  var LEAD_RETRY_MS = [3000, 15000];
  var LEAD_TYPING_MS = 1500; // saved this long after typing stops
  var lead = readLead(); // { id, change, saved: the name and phone the server has, closed: an order exists }
  var leadHere = false; // the form had a lead since this page was loaded
  var leadTimer = 0;
  var entered = { phone: null, at: 0 }; // the valid number in the field, and since when

  function readLead() {
    try { return JSON.parse(sessionStorage.getItem(LEAD_KEY)) || {}; } catch (e) { return {}; }
  }

  function randomId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    var hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) { return (b + 256).toString(16).slice(1); }).join("");
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  }

  function sendLead(body, tries) {
    var again = function () {
      if (tries < LEAD_RETRY_MS.length) {
        setTimeout(function () { sendLead(body, tries + 1); }, LEAD_RETRY_MS[tries]);
      }
    };
    fetch("/api/checkout-lead", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true, // still sent when the page is closed
      priority: "low"
    }).then(function (res) { if (res.status >= 500) again(); }, again);
  }

  function notePhone() {
    var phone = normalizePhone(fields.phone.value);
    if (phone !== entered.phone) entered = { phone: phone, at: Date.now() };
    return phone;
  }

  // The name and number in the form as one text, or "" while they cannot be saved.
  function wantedLead() {
    var name = str(fields.name.value);
    var phone = notePhone();
    return !trap.value && name.length >= 2 && name.length <= 80 && phone ? name + "|" + phone : "";
  }

  function syncLead() {
    clearTimeout(leadTimer);
    try {
      if (lead.closed) return;
      var wanted = wantedLead();
      var phone = entered.phone;
      if (wanted) leadHere = true;
      if (wanted === (lead.saved || "")) return;
      // After a refresh the form is empty. That is not a cleared number: the lead stays, unless another number is typed.
      if (!leadHere && (!phone || lead.saved.split("|").pop() === phone)) return;
      if (wanted) {
        lead.id = lead.id || randomId();
        lead.change = (lead.change || 0) + 1;
        lead.saved = wanted;
        sendLead({
          id: lead.id, change: lead.change, name: str(fields.name.value), phone: phone, consent: true,
          consentAge: Date.now() - entered.at
        }, 0);
      } else {
        removeLead();
      }
      storeLead();
    } catch (e) { /* the checkout works without it */ }
  }

  function removeLead() {
    if (lead.saved) sendLead({ id: lead.id, remove: true }, 0);
    lead.id = lead.saved = ""; // a deleted lead never comes back: the next one gets a new ID
  }

  function storeLead() {
    try { sessionStorage.setItem(LEAD_KEY, JSON.stringify(lead)); } catch (e) { /* storage blocked: works until a refresh */ }
  }

  // An order now exists, and it has its own reminder.
  function closeLead() {
    try {
      removeLead();
      lead.closed = true;
      storeLead();
    } catch (e) { /* the server skips a phone that has an order */ }
  }

  Object.keys(fields).forEach(function (f) { fields[f].addEventListener("blur", syncLead); });
  [fields.name, fields.phone].forEach(function (input) {
    input.addEventListener("input", function () {
      notePhone();
      clearTimeout(leadTimer);
      leadTimer = setTimeout(syncLead, LEAD_TYPING_MS);
    });
  });
  // Left while still in a field: a new number is saved, and one that was being corrected must not get the message.
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") syncLead(); });
  window.addEventListener("pagehide", syncLead);
  // Some browsers fill the form in again after a refresh. Then clearing the number deletes the lead as usual.
  window.addEventListener("pageshow", function () { if (lead.saved && wantedLead() === lead.saved) leadHere = true; });

  // ---------- success ----------
  function el(tag, text) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  // Paid, but the server refused the payment or could not check it. Never says that access was sent.
  function showNotConfirmed() {
    var wrap = el("div");
    wrap.className = "done";
    wrap.setAttribute("role", "status");
    var h = el("h2", "Payment received");
    h.tabIndex = -1;
    var p = el("p", "We could not confirm it automatically. Please don't pay again. WhatsApp us at ");
    p.appendChild(supportLink());
    p.appendChild(document.createTextNode(" and we will check it."));
    wrap.appendChild(h);
    wrap.appendChild(p);
    showResult(wrap, h);
  }

  function supportLink() {
    var a = el("a", SUPPORT_WA_TEXT);
    a.href = SUPPORT_WA_URL;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  // Replaces the form, so nobody pays again by accident.
  function showResult(wrap, h) {
    area.replaceChildren(wrap);
    h.focus();
    var card = area.closest(".co-card");
    // html has scroll-padding-top, so this lands below the sticky bar.
    if (card && card.getBoundingClientRect().top < 80) card.scrollIntoView({ block: "start" });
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
    p2.appendChild(supportLink());
    p2.appendChild(document.createTextNode("."));

    wrap.appendChild(icon);
    wrap.appendChild(h);
    wrap.appendChild(p1);
    wrap.appendChild(p2);

    showResult(wrap, h);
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
        name: data.name, email: data.email, phone: data.phone,
        offerEndsAt: data.offerEndsAt // only with a private offer
      }));
    } catch (e) { /* storage blocked: ignore */ }
  }

  function readPayment() {
    try { return JSON.parse(sessionStorage.getItem(SAVED_KEY) || "null"); } catch (e) { return null; }
  }

  function clearPayment() {
    try { sessionStorage.removeItem(SAVED_KEY); } catch (e) { /* storage blocked: ignore */ }
  }

  // Handles /checkout?payment=success&order=..., ?payment=failed and ?payment=check from /api/payment-return.
  // check: the buyer paid, but the payment does not fit the order.
  // The link alone proves nothing: success is shown only for the order this tab saved.
  function handleReturn() {
    var params = new URLSearchParams(location.search);
    var payment = params.get("payment");
    var orderId = params.get("order");
    var sure = params.get("sure") !== "0";
    if (payment !== "success" && payment !== "failed" && payment !== "check") return;

    params.delete("payment");
    params.delete("order");
    params.delete("sure");
    var rest = params.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + location.hash);

    var saved = readPayment();
    if (payment === "check") {
      clearPayment();
      if (saved) showPaidOffer(saved);
      showNotConfirmed();
      return;
    }
    if (payment === "success") {
      if (!saved || !saved.orderId || saved.orderId !== orderId) {
        showFormMessage(MAYBE_PAID); // no Purchase event: this tab cannot tell which order was paid
        return;
      }
      clearPayment();
      showPaidOffer(saved);
      if (saved.offerEndsAt && !sure) { showNotConfirmed(); return; }
      showSuccess(saved.email);
      track("purchase", saved);
      return;
    }

    if (saved) {
      fields.name.value = str(saved.name);
      fields.phone.value = str(saved.phone).replace(/^\+91/, ""); // the field already shows +91
      fields.email.value = str(saved.email);
      fields.confirmEmail.value = str(saved.email);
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
      handler: function (response) {
        lastOrder = null;
        if (IN_APP) clearPayment();
        if (data.offerEndsAt) { data.paid = true; confirmOffer(data, response); return; }
        showSuccess(data.email);
        track("purchase", data);
      },
      modal: {
        ondismiss: function () {
          if (data.paid) return; // the server is confirming the payment
          setBusy(false);
          formErr.textContent = DISMISSED;
        }
      }
    };
    // With an offer, the Razorpay window closes a little after the offer ends.
    if (data.offerEndsAt) options.timeout = Math.ceil((data.offerEndsAt + OFFER_EXTRA_MS - Date.now()) / 1000);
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
    var offerEndsAt = offer ? offer.endsAt : 0;
    if (offer) body.offer = offerToken;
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
    if (res.ok && data && data.orderId) {
      if (offerEndsAt) data.offerEndsAt = offerEndsAt;
      return { data: data };
    }
    if (data && data.offerEnded === true) return { offerEnded: true };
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

    setBusy(true);

    // Wait for the answer about the offer, so the price on the page is always the price that is charged.
    if (offerToken && !offer) {
      await checkOffer();
      if (!offer) {
        if (!offerToken) { stopEndedOffer(); return; }
        setBusy(false);
        formErr.textContent = NETWORK_ERROR;
        return;
      }
    }
    var withOffer = Boolean(offer);

    try {
      await loadRazorpay();
    } catch (err) {
      setBusy(false);
      formErr.textContent = RZP_LOAD_ERROR;
      return;
    }

    tickOffer();
    if (withOffer && !offer) { stopEndedOffer(); return; } // it ended just now

    var key = JSON.stringify([details, withOffer]); // an order made with an offer is not reused after it ends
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
      if (result.offerEnded) {
        endOffer();
        stopEndedOffer();
        return;
      }
      if (result.error) {
        setBusy(false);
        formErr.textContent = result.error;
        return;
      }
      data = result.data;
      lastOrder = { key: key, data: data };
      closeLead();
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
  if (offerToken) checkOffer(); // after handleReturn: a finished payment has already cleared it
})();
