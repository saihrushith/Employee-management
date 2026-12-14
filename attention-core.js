/* Pure decision logic for the camera attention checks.
   Runs in the browser (window.AttnCore) and in Node (module.exports) so it can be unit tested. No DOM access here. */
(function (root) {
  'use strict';

  // Cameras that are not a real camera. Matched against the camera's device label.
  const VIRTUAL_CAM_RE = /obs[ -]?(virtual|studio)|virtual|manycam|snap camera|xsplit|droidcam|iriun|camo studio|webcamoid|splitcam|chromacam|e2esoft|vcam|ndi |screen ?capture|mmhmm/i;

  // Where the nose tip sits between the two jaw edges: 0.5 = facing the camera, towards 0 or 1 = head turned.
  function yawRatio(pts) {
    if (!pts || pts.length < 31) return null;
    const w = pts[16].x - pts[0].x;
    if (!(w > 8)) return null;
    return (pts[30].x - pts[0].x) / w;
  }
  // 'front' = facing the screen, 'side' = head turned, 'none' = no usable face.
  function classifyFace(pts, yawTol) {
    const r = yawRatio(pts);
    if (r == null) return 'none';
    return Math.abs(r - 0.5) > (yawTol == null ? 0.17 : yawTol) ? 'side' : 'front';
  }

  function meanLuma(g) { let s = 0; for (let i = 0; i < g.length; i++) s += g[i]; return g.length ? s / g.length : 0; }
  function meanAbsDiff(a, b) { if (!a || !b || a.length !== b.length) return null; let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }

  // Fires once when a condition has held continuously for holdMs; re-arms after it has been false for rearmMs.
  function makeLatch(holdMs, rearmMs) {
    let since = null, off = null, fired = false;
    return {
      step(cond, now) {
        if (cond) {
          off = null; if (since == null) since = now;
          if (!fired && now - since >= holdMs) { fired = true; return true; }
        } else {
          since = null; if (off == null) off = now;
          if (fired && now - off >= rearmMs) fired = false;
        }
        return false;
      },
      reset() { since = off = null; fired = false; }
    };
  }

  /* State machine: feed one observation every ~2 s.
     'away'         no face in at least 85% of the samples during the last cfg.away seconds
     'looking_away' no face or a turned head in at least 85% of the samples during the last cfg.look seconds, with a turned head in at least 30%
     back to 'ok'   two facing samples in a row.
     Rolling ratios (not "unbroken runs") so a flickering detector in poor light does not raise false alarms. */
  function makeAttention(cfg) {
    cfg = Object.assign({ away: 15, look: 20 }, cfg);
    const buf = []; let state = 'ok';
    const medianDt = () => { if (buf.length < 3) return 2000; const g = []; for (let i = Math.max(1, buf.length - 8); i < buf.length; i++) g.push(buf[i].t - buf[i - 1].t); g.sort((x, y) => x - y); return Math.max(500, g[Math.floor(g.length / 2)]); };
    const need = (ms) => Math.max(2, Math.floor((ms / medianDt()) * 0.6));
    const frac = (a, f) => (a.length ? a.filter(f).length / a.length : 0);
    return {
      get state() { return state; },
      config(c) { cfg = Object.assign({}, cfg, c); },
      reset() { state = 'ok'; buf.length = 0; },
      step(obs, now) {
        buf.push({ t: now, o: obs });
        while (buf.length && now - buf[0].t > 120000) buf.shift();
        const aMs = cfg.away * 1000, lMs = cfg.look * 1000;
        const aw = buf.filter((s) => now - s.t <= aMs), lw = buf.filter((s) => now - s.t <= lMs);
        const away = aw.length >= need(aMs) && now - aw[0].t >= aMs * 0.6 && frac(aw, (s) => s.o === 'none') >= 0.85;
        const look = lw.length >= need(lMs) && now - lw[0].t >= lMs * 0.6 && frac(lw, (s) => s.o !== 'front') >= 0.85 && frac(lw, (s) => s.o === 'side') >= 0.3;
        const n = buf.length;
        const present = (o) => o === 'front' || o === 'down';   // 'down' = head down while working: counts as present
        const back = n >= 2 && present(buf[n - 1].o) && present(buf[n - 2].o);
        const prev = state;
        if (state === 'ok') { if (away) state = 'away'; else if (look) state = 'looking_away'; }
        else if (back) state = 'ok';
        else if (state === 'looking_away' && away) state = 'away';
        return { state, prev, changed: state !== prev, agoSec: state === 'away' ? cfg.away : state === 'looking_away' ? cfg.look : 0 };
      }
    };
  }

  const api = { VIRTUAL_CAM_RE, yawRatio, classifyFace, meanLuma, meanAbsDiff, makeLatch, makeAttention };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.AttnCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
