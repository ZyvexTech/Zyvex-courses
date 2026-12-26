// Meta's click ID (fbc), which links a sale to the ad that was clicked.
// Format from Meta's docs: fb.1.<time in milliseconds>.<fbclid>. fbclid is case sensitive: never change it.
const COOKIE_RE = /^fb\.\d+\.(\d+)\.(.+)$/;
const MAX_FBCLID = 500; // track.js and create-order.js cut longer values, and a cut fbclid is useless
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // an older time, or one in the future, means a wrong clock

// cookie: the _fbc cookie, or null. seenAt: when the visitor first arrived with this fbclid, in milliseconds.
// The cookie wins, unless the visitor arrived with a different fbclid after the cookie was made.
// Without a usable seenAt, the current time (the order's created time) is used.
export function chooseFbc({ fbclid, cookie = null, seenAt }) {
  if (!fbclid || fbclid.length >= MAX_FBCLID) return cookie;
  const now = Date.now();
  const seen = Number.isFinite(seenAt) ? Math.floor(seenAt) : now;

  const [, cookieTime, cookieId] = COOKIE_RE.exec(cookie ?? "") ?? [];
  if (cookieId) {
    const sameClick = cookieId === fbclid || cookieId.startsWith(`${fbclid}.`); // Meta can add a suffix
    if (sameClick || seen <= Number(cookieTime)) return cookie;
  }
  const time = seen <= now && seen > now - MAX_AGE_MS ? seen : now;
  return `fb.1.${time}.${fbclid}`;
}

// The fbclid inside an fbc value, without the suffix Meta can add after a dot. Null when there is none.
export function fbclidFromFbc(fbc) {
  return COOKIE_RE.exec(fbc ?? "")?.[2].split(".")[0] || null;
}
