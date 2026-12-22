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
  try {
    localStorage.setItem("zx_track", JSON.stringify({ savedAt: Date.now(), values: values }));
  } catch (e) { /* storage blocked: ignore */ }
})();
