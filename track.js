// Saves ad tracking values from the URL so the checkout can send them with the order.
(function () {
  var KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid"];
  var params;
  try { params = new URLSearchParams(location.search); } catch (e) { return; }
  var values = {}, found = false;
  KEYS.forEach(function (key) {
    var value = params.get(key);
    if (value) { values[key] = value.slice(0, 500); found = true; }
  });
  if (!found) return;
  // Meta needs the time of the first visit with this fbclid, so a repeat visit keeps the earlier time.
  function firstSeen(fbclid, now) {
    try {
      var old = JSON.parse(localStorage.getItem("zx_track") || "null");
      if (old && old.values && old.values.fbclid === fbclid) return old.fbclidAt || old.savedAt || now;
    } catch (e) { /* storage blocked or bad data: ignore */ }
    return now;
  }
  // A visit without fbclid keeps the saved one and its time, for 90 days like Meta's own cookie.
  function keepSavedClick(record) {
    try {
      var old = JSON.parse(localStorage.getItem("zx_track") || "null");
      var clickedAt = old.fbclidAt || old.savedAt;
      if (old.values.fbclid && record.savedAt - clickedAt < 90 * 24 * 60 * 60 * 1000) {
        record.values.fbclid = old.values.fbclid;
        record.fbclidAt = clickedAt;
      }
    } catch (e) { /* nothing saved, storage blocked or bad data: ignore */ }
  }
  try {
    var record = { savedAt: Date.now(), values: values };
    if (values.fbclid) record.fbclidAt = firstSeen(values.fbclid, record.savedAt);
    else keepSavedClick(record);
    localStorage.setItem("zx_track", JSON.stringify(record));
  } catch (e) { /* storage blocked: ignore */ }
})();


// Meta Pixel (browser side) and Google Analytics. Used on the landing page and checkout page only.
// Real events go out only on LIVE_HOST, or in a tab opened with ?pixeltest=1. Anywhere else they are logged.
// Never pass the buyer's name, email or phone to anything in here.
(function () {
  "use strict";

  var PIXEL_ID = "1486554342897347";
  var GA_ID = "G-T8HQCPNM2E";
  var LIVE_HOST = "build.zyvextech.co";
  var TEST_KEY = "zx_pixeltest";
  var LANDING_VALUE = 799; // rupees

  var isLanding = /^\/(?:index(?:\.html)?)?$/.test(location.pathname);
  var isCheckout = /^\/checkout(?:\.html)?\/?$/.test(location.pathname);
  if (!isLanding && !isCheckout) return;
  if (window.top !== window.self) return; // phone.html shows the landing page in a frame: not a real visit

  // The Pixel reports the page URL and referrer to Meta. If checkout.js ever fails to load, the browser
  // submits the form by itself and puts the buyer's details in the URL, so nothing may be sent then.
  var PERSONAL = /[?&](?:name|email|confirmEmail|phone)=/i;
  if (PERSONAL.test(location.search) || PERSONAL.test(document.referrer)) return;
  // A private offer token must never reach Meta or Google. checkout.html takes it out of the address first.
  // If that failed, nothing is sent.
  var OFFER_LINK = /\/checkout(?:\.html)?\/?\?(?:[^#]*&)?offer=/i;
  if (OFFER_LINK.test(location.href) || OFFER_LINK.test(document.referrer)) return;

  function store(key, value) {
    try {
      if (value === undefined) return sessionStorage.getItem(key);
      sessionStorage.setItem(key, value);
    } catch (e) { /* storage blocked: ignore */ }
    return null;
  }

  var testMode = false;
  try { testMode = new URLSearchParams(location.search).get("pixeltest") === "1"; } catch (e) { /* ignore */ }
  if (testMode) store(TEST_KEY, "1");
  else testMode = store(TEST_KEY) === "1";

  var live = testMode || location.hostname === LIVE_HOST;

  function send(name, params, eventID, logOnly) {
    try {
      if (!live || logOnly) {
        console.log(["[track] would send", name, params && JSON.stringify(params), eventID].filter(Boolean).join(" "));
      } else if (eventID) {
        window.fbq("track", name, params, { eventID: eventID });
      } else if (params) {
        window.fbq("track", name, params);
      } else {
        window.fbq("track", name);
      }
    } catch (e) { /* tracking must never break the page */ }
  }

  function product(value) {
    return {
      content_name: "AI Video Editing With Claude",
      content_ids: ["ai-video-editing-claude"],
      content_type: "product",
      currency: "INR",
      value: value
    };
  }

  // Sends the same product to Google Analytics, right after the matching Pixel event.
  function sendGoogle(name, item, logOnly, orderId) {
    try {
      var params = {
        currency: item.currency,
        value: item.value,
        items: [{ item_id: item.content_ids[0], item_name: item.content_name, price: item.value, quantity: 1 }]
      };
      if (orderId) params.transaction_id = orderId;
      if (testMode) params.debug_mode = true; // Google only reads it on the event itself
      if (!live || logOnly) console.log("[track] would send to Google", name, JSON.stringify(params));
      else window.gtag("event", name, params);
    } catch (e) { /* tracking must never break the page */ }
  }

  // The page URL for Google. Only ad tags are kept, so nothing about the buyer or the payment can be in it.
  function googlePageUrl() {
    var kept = new URLSearchParams();
    new URLSearchParams(location.search).forEach(function (value, key) {
      if (/^(?:utm_\w+|gclid|gbraid|wbraid|fbclid)$/.test(key) && value.indexOf("@") < 0) kept.append(key, value);
    });
    var query = kept.toString();
    return location.origin + location.pathname + (query ? "?" + query : "");
  }

  // True only the first time an event ID is seen. Memory covers browsers that block sessionStorage.
  var seen = {};
  function firstTime(eventID) {
    var key = "zx_sent_" + eventID;
    if (seen[key] || store(key)) return false;
    seen[key] = true;
    store(key, "1");
    return true;
  }

  // order: { orderId, amount (paise), keyId } from /api/create-order
  function sendOrderEvent(name, prefix, order, logOnly) {
    try {
      var eventID = prefix + order.orderId;
      if (!firstTime(eventID)) return;
      var item = product(order.amount / 100);
      send(name, item, eventID, logOnly);
      if (name === "Purchase") sendGoogle("purchase", item, logOnly, order.orderId);
      else sendGoogle("begin_checkout", item, logOnly);
    } catch (e) { /* tracking must never break checkout */ }
  }

  // Called by checkout.js.
  window.zxTrack = {
    initiateCheckout: function (order) {
      sendOrderEvent("InitiateCheckout", "ic_", order, false);
    },
    purchase: function (order) {
      // Razorpay test payments are not real sales.
      var testPayment = /^rzp_test_/.test(order && order.keyId);
      sendOrderEvent("Purchase", "purchase_", order, testPayment && !testMode);
    }
  };

  if (live) {
    try {
      // Meta's standard base code.
      !function(f,b,e,v,n,t,s)
      {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
      n.callMethod.apply(n,arguments):n.queue.push(arguments)};
      if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
      n.queue=[];t=b.createElement(e);t.async=!0;
      t.src=v;s=b.getElementsByTagName(e)[0];
      s.parentNode.insertBefore(t,s)}(window, document,'script',
      'https://connect.facebook.net/en_US/fbevents.js');
      window.fbq.disablePushState = true; // no extra PageView when the URL changes without a page load
      window.fbq("set", "autoConfig", false, PIXEL_ID); // no automatic button or page events
      window.fbq("init", PIXEL_ID);
    } catch (e) { /* tracking must never break the page */ }

    // Google Analytics, apart from Meta so that a problem in one cannot stop the other.
    try {
      window.dataLayer = window.dataLayer || [];
      window.gtag = function () { window.dataLayer.push(arguments); };
      // Google's script sets up GA_ID by itself as soon as it reads "js", and then ignores the options in our config.
      // So the page address is set first, its own page_view is switched off, and ours is sent instead.
      window.gtag("set", { page_location: googlePageUrl(), send_page_view: false });
      window.gtag("js", new Date());
      window.gtag("config", GA_ID, testMode ? { debug_mode: true } : {});
      window.gtag("event", "page_view", testMode ? { debug_mode: true } : {}); // debug_mode: false would not turn it off
      var tag = document.createElement("script");
      tag.async = true;
      tag.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
      document.head.appendChild(tag);
    } catch (e) { /* tracking must never break the page */ }
  }

  send("PageView");
  if (isLanding) {
    send("ViewContent", product(LANDING_VALUE));
    sendGoogle("view_item", product(LANDING_VALUE));
  }
})();
