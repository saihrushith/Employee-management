'use strict';
/* Strict mode v1.
   Employee side : consent gate, screen/camera recording, activity log, camera attention checks, anti-cheating checks.
   Manager side  : pop-up alerts, recordings playback, reports and CSV export, settings.
   Loaded after app.js and attention-core.js. app.js calls into it through on()/emit(); every handler fails soft,
   so a problem here can never stop the base app. Never records or sends what is typed: only counts. */
(function () {
  /* ---------------- helpers ---------------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // the database client only sends a request when its result is awaited or .then() is attached
  const fire = (p) => { try { Promise.resolve(p).then(() => {}, () => {}); } catch (_) { /* ignore */ } };
  const toBlob = (cv, q) => new Promise((r) => cv.toBlob(r, 'image/jpeg', q || 0.6));
  const loadScript = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('could not load ' + src)); document.head.appendChild(s); });
  const cs = () => CFG.S || {};
  const isEmp = () => !!(me && me.role === 'employee');
  const istDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: CFG.tz });
  const fmtS = (ts) => new Date(ts).toLocaleTimeString('en-IN', { timeZone: CFG.tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
  const bytesFmt = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB');
  const S = { policyOk: false, sysIdle: null, locked: false, idle: null, camTrack: null, camLabel: '' };

  Object.assign(EVT, {
    policy_accepted: 'Accepted the monitoring policy',
    attention_away: 'AWAY from the camera', attention_looking_away: 'Looking away from the screen', attention_ok: 'Back in front of the screen', attention_unavailable: 'Camera attention check unavailable',
    camera_covered: 'Camera covered or dark', camera_frozen: 'CAMERA IMAGE FROZEN', virtual_camera: 'VIRTUAL CAMERA detected', multiple_faces: 'More than one person in view',
    second_monitor: 'Second monitor detected', network_back: 'Internet connection back', idle_detector_denied: 'Computer-wide idle detection not allowed',
    screen_locked: 'Computer screen LOCKED', screen_unlocked: 'Computer screen unlocked', recording_failed: 'Recording problem'
  });
  // how serious each kind is, for the reports
  const SEV = {
    attention_away: 'high', share_stopped: 'high', camera_stopped: 'high', camera_covered: 'high', camera_frozen: 'high', virtual_camera: 'high',
    attention_looking_away: 'med', wrong_surface: 'med', multiple_faces: 'med', second_monitor: 'med', tab_closed: 'med', screen_locked: 'med', camera_denied: 'med', offline_gap: 'med', recording_failed: 'med',
    idle_start: 'low', idle_detector_denied: 'low', network_back: 'low', second_login: 'low', attention_unavailable: 'low'
  };

  /* =====================================================================
     EMPLOYEE SIDE
     ===================================================================== */

  /* ---------- consent gate ---------- */
  async function policyState() {
    const ver = cs().policy_version || 0; if (!ver) return { skip: true };
    const [a, b] = await Promise.all([
      sb.from('policy_versions').select('*').eq('version', ver).maybeSingle(),
      sb.from('policy_acceptances').select('version').eq('user_id', me.id).eq('version', ver).maybeSingle()
    ]);
    if (a.error || b.error) throw new Error((a.error || b.error).message);
    return { ver, pv: a.data, accepted: !!b.data };
  }
  function policyText(pv) {
    const s = cs(); const camRec = !!(me.record_camera && me.camera_required);
    const acct = [
      `- Screen: shown live to your manager${me.record_screen ? ' and RECORDED' : ' (not recorded)'}.`,
      me.camera_required ? `- Camera: shown live to your manager${camRec ? ' and RECORDED' : ' (not recorded)'}.` : null
    ].filter(Boolean).join('\n');
    let t = pv.body.replace('{account}', acct).replace('{retention}', String(s.retention_days || 14)).replace('{lunch}', s.record_lunch ? 'Recording continues during lunch.' : 'Recording is paused while you are on lunch.');
    if (me.camera_required && pv.camera_addendum) t += '\n\n' + pv.camera_addendum.replace('{cam_rec}', camRec ? 'also recorded' : 'not recorded');
    return t;
  }
  function showPolicy(ver, pv, readOnly) {
    return new Promise((resolve) => {
      const old = $('policyGate'); if (old) old.remove();
      const host = document.createElement('div'); host.id = 'policyGate'; host.className = 'gate'; host.style.zIndex = 35;
      host.innerHTML = '<div class="box" style="max-width:660px;text-align:left"><h2>Monitoring policy</h2><div class="policytext"></div><div id="polErr" class="err"></div><div class="row"></div></div>';
      host.querySelector('.policytext').textContent = policyText(pv);
      const row = host.querySelector('.row');
      if (readOnly) { const c = document.createElement('button'); c.textContent = 'Close'; c.onclick = () => { host.remove(); resolve(true); }; row.appendChild(c); }
      else {
        const ok = document.createElement('button'); ok.id = 'polOk'; ok.textContent = 'I have read this and I agree';
        const out = document.createElement('button'); out.className = 'ghost'; out.textContent = 'Log out'; out.onclick = () => $('eOut').click();
        ok.onclick = async () => {
          ok.disabled = true; $('polErr').textContent = '';
          const snap = { record_screen: !!me.record_screen, record_camera: !!me.record_camera, camera_required: !!me.camera_required, retention_days: cs().retention_days || 14, record_lunch: !!cs().record_lunch };
          const { error } = await sb.rpc('rpc_accept_policy', { p_version: ver, p_ua: navigator.userAgent, p_snapshot: snap });
          if (error) { ok.disabled = false; $('polErr').textContent = 'Could not save your agreement: ' + error.message; return; }
          host.remove(); resolve(true);
        };
        row.appendChild(ok); row.appendChild(out);
      }
      document.body.appendChild(host);
    });
  }
  let policyPromise = null;
  function ensurePolicy() {
    if (S.policyOk) return Promise.resolve(true);
    if (policyPromise) return policyPromise;
    policyPromise = (async () => {
      for (;;) {
        try {
          const st = await policyState();
          if (st.skip || !st.pv || st.accepted) { S.policyOk = true; return true; }
          if (await showPolicy(st.ver, st.pv, false)) { S.policyOk = true; return true; }
        } catch (e) { const g = $('gateErr'); if (g) g.textContent = 'Could not load the monitoring policy (' + (e.message || e) + '). Retrying…'; await sleep(4000); }
      }
    })().finally(() => { policyPromise = null; emit('streams'); });
    return policyPromise;
  }
  async function viewPolicy() { try { const st = await policyState(); if (st.pv) await showPolicy(st.ver, st.pv, true); } catch (_) { /* ignore */ } }
  window.strictBeforeShare = async () => (isEmp() ? ensurePolicy() : true);

  /* ---------- event helper (returns the new event id) ---------- */
  async function flag(kind, detail, evidence) {
    if (!isEmp() || !E.sid) return null;
    const { data: id, error } = await sb.rpc('rpc_flag', { p_session: E.sid, p_kind: kind, p_detail: detail || null });
    if (error) return null;
    if (evidence && id) takeEvidence(id, kind);
    return id;
  }

  /* ---------- computer-wide idle / screen lock (optional, needs one permission click) ---------- */
  async function enableIdle() {
    if (S.idle || !('IdleDetector' in window)) return;
    try {
      const perm = await IdleDetector.requestPermission();
      if (perm !== 'granted') { S.idleDenied = true; flag('idle_detector_denied', 'Permission ' + perm); renderIdleBtn(); return; }
      const det = new IdleDetector(); const ctrl = new AbortController();
      const upd = () => {
        const was = S.locked; S.sysIdle = det.userState === 'idle'; S.locked = det.screenState === 'locked';
        if (!S.sysIdle && E.state !== 'lunch') E.lastAct = Date.now();
        if (S.locked && !was) flag('screen_locked', 'Computer screen locked', true); else if (!S.locked && was) flag('screen_unlocked', 'Computer screen unlocked');
      };
      det.addEventListener('change', upd);
      await det.start({ threshold: 60000, signal: ctrl.signal }); S.idle = { det, ctrl }; upd();
    } catch (e) { S.idleDenied = true; flag('idle_detector_denied', String((e && e.name) || e)); }
    renderIdleBtn();
  }
  function renderIdleBtn() { const b = $('eIdleBtn'); if (b) b.classList.toggle('hidden', !isEmp() || !('IdleDetector' in window) || !!S.idle || !!S.idleDenied); }

  /* ---------- recording: screen and camera, in short standalone segments ---------- */
  const REC = { parts: {}, queue: [], busy: false, stopped: false, warned: false };
  const recMime = () => { for (const m of ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']) if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m; return null; };
  const recWanted = (kind) => (kind === 'screen' ? !!(me.record_screen && E.stream) : !!(me.record_camera && me.camera_required && E.cam));
  const recAllowedNow = () => E.state !== 'lunch' || !!cs().record_lunch;
  function openSeg(kind) {
    const stream = kind === 'screen' ? E.stream : E.cam; const mime = recMime();
    if (!stream || !mime) return;
    let mr;
    try { mr = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: kind === 'screen' ? 150000 : 100000 }); }
    catch (e) { if (!REC.warned) { REC.warned = true; flag('recording_failed', String((e && e.message) || e)); } return; }
    const part = { kind, mr, stream, chunks: [], started: Date.now(), timer: null };
    mr.ondataavailable = (ev) => { if (ev.data && ev.data.size) part.chunks.push(ev.data); };
    mr.onerror = () => { try { if (mr.state !== 'inactive') mr.stop(); } catch (_) { /* ignore */ } };
    mr.onstop = () => {
      clearTimeout(part.timer); if (REC.parts[kind] === part) delete REC.parts[kind];
      const blob = new Blob(part.chunks, { type: mime.split(';')[0] }); part.chunks = [];
      if (blob.size > 500) enqueueUpload({ kind, blob, started: part.started, ended: Date.now() });
      setTimeout(syncRecorders, 0); renderEmpStrict();
    };
    try { mr.start(1000); } catch (_) { return; }
    part.timer = setTimeout(() => { try { if (mr.state !== 'inactive') mr.stop(); } catch (_) { /* ignore */ } }, Math.max(5, cs().rec_segment_s || 120) * 1000);
    REC.parts[kind] = part;
  }
  function closeSeg(kind) { const p = REC.parts[kind]; if (p) { try { if (p.mr.state !== 'inactive') p.mr.stop(); } catch (_) { /* ignore */ } } }
  function syncRecorders() {
    if (!isEmp() || REC.stopped || E.loggingOut) return;
    for (const kind of ['screen', 'camera']) {
      const want = recWanted(kind) && recAllowedNow() && S.policyOk; const part = REC.parts[kind];
      if (want && !part) openSeg(kind);
      else if (!want && part) closeSeg(kind);
      else if (want && part && part.stream !== (kind === 'screen' ? E.stream : E.cam)) closeSeg(kind);   // new stream after a re-share: start a fresh segment
    }
  }
  function enqueueUpload(it) {
    REC.queue.push(Object.assign({ tries: 0 }, it));
    let bytes = REC.queue.reduce((s, x) => s + x.blob.size, 0);
    while (bytes > 80e6 && REC.queue.length > 1) { bytes -= REC.queue.shift().blob.size; if (!REC.warned) { REC.warned = true; flag('recording_failed', 'Upload backlog too large, oldest segment dropped'); } }
    pumpQueue();
  }
  async function uploadItem(it) {
    const ext = it.blob.type.includes('jpeg') ? 'jpg' : 'webm'; const uniq = it.kind.startsWith('evidence') ? '_' + Math.random().toString(36).slice(2, 6) : '';
    const path = `${me.id}/${istDay(it.started)}/${it.kind}_${it.started}${uniq}.${ext}`;
    const up = await sb.storage.from('recordings').upload(path, it.blob, { contentType: it.blob.type, upsert: false });
    if (up.error && !/exist|duplicate/i.test(up.error.message || '')) return false;
    const r = await sb.rpc('rpc_add_recording', { p_session: E.sid, p_kind: it.kind, p_started: new Date(it.started).toISOString(), p_ended: new Date(it.ended).toISOString(), p_path: path, p_bytes: it.blob.size, p_mime: it.blob.type, p_event_id: it.eventId || null, p_note: it.note || null });
    return !r.error;
  }
  async function pumpQueue() {
    if (REC.busy) return; REC.busy = true;
    try {
      while (REC.queue.length) {
        const it = REC.queue[0]; let ok = false;
        try { ok = await uploadItem(it); } catch (_) { ok = false; }
        if (ok) REC.queue.shift();
        else { it.tries++; if (it.tries >= 6) { REC.queue.shift(); if (!REC.warned) { REC.warned = true; flag('recording_failed', 'Upload failed repeatedly for ' + it.kind); } } else await sleep(Math.min(30000, 2000 * 2 ** it.tries)); }
      }
    } finally { REC.busy = false; }
  }
  async function waitQueue(ms) { const t0 = Date.now(); while ((REC.queue.length || REC.busy || Object.keys(REC.parts).length) && Date.now() - t0 < ms) await sleep(200); }
  window.strictFlush = async () => { REC.stopped = true; Object.keys(REC.parts).forEach(closeSeg); await waitQueue(9000); };
  window.strictStop = () => { REC.stopped = true; Object.keys(REC.parts).forEach(closeSeg); };

  /* ---------- evidence stills (camera + screen) when something is flagged ---------- */
  async function takeEvidence(eventId, note) {
    const jobs = [];
    if (me.record_camera && me.camera_required) try { const c = await camCanvas(480); if (c) jobs.push(['evidence_camera', await toBlob(c, 0.6)]); } catch (_) { /* ignore */ }
    try {
      if (me.record_screen && E.stream && E.video && E.video.videoWidth) { const w = 960, h = Math.round((w * E.video.videoHeight) / E.video.videoWidth); const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(E.video, 0, 0, w, h); jobs.push(['evidence_screen', await toBlob(c, 0.5)]); }
    } catch (_) { /* ignore */ }
    const now = Date.now(); jobs.forEach(([kind, blob]) => { if (blob) enqueueUpload({ kind, blob, started: now, ended: now, eventId, note }); });
  }

  /* ---------- activity record: counts per interval (never which keys) ---------- */
  const TEL = { keys: 0, clicks: 0, moves: 0, scrolls: 0, lastMove: 0, sum: 0, n: 0, pending: [], ms: 60000, start: 0, offlineAt: null, extFlag: false, started: false, busy: false };
  function startTelemetry() {
    if (TEL.started) return; TEL.started = true;
    TEL.ms = Math.max(5, cs().telemetry_s || 60) * 1000; TEL.start = Math.floor(Date.now() / TEL.ms) * TEL.ms;
    const opt = { passive: true, capture: true };
    document.addEventListener('keydown', () => { TEL.keys++; }, opt);                    // a count only: the key is never read
    document.addEventListener('mousedown', () => { TEL.clicks++; }, opt);
    document.addEventListener('mousemove', () => { const n = Date.now(); if (n - TEL.lastMove > 150) { TEL.moves++; TEL.lastMove = n; } }, opt);
    document.addEventListener('wheel', () => { TEL.scrolls++; }, opt);
    document.addEventListener('scroll', () => { TEL.scrolls++; }, opt);
    window.addEventListener('offline', () => { TEL.offlineAt = Date.now(); });
    window.addEventListener('online', () => { if (TEL.offlineAt) { const s = Math.round((Date.now() - TEL.offlineAt) / 1000); TEL.offlineAt = null; flag('network_back', `Offline for ${s}s`); } });
  }
  function telTick(now) {
    if (!TEL.started) return;
    TEL.sum += E.change || 0; TEL.n++;
    if (now < TEL.start + TEL.ms) return;
    TEL.pending.push({
      bucket: new Date(TEL.start).toISOString(), keys: TEL.keys, clicks: TEL.clicks, moves: TEL.moves, scrolls: TEL.scrolls, change_pct: TEL.n ? +(TEL.sum / TEL.n).toFixed(3) : 0,
      state: E.state, attention: me.camera_required ? AT.sm.state : null, camera: !!E.cam, sharing: !!E.stream, visible: !document.hidden, sys_idle: S.sysIdle,
      online: navigator.onLine, recording: Object.keys(REC.parts).length > 0, monitors: window.screen && screen.isExtended ? 2 : 1
    });
    if (TEL.pending.length > 60) TEL.pending.shift();
    TEL.keys = TEL.clicks = TEL.moves = TEL.scrolls = 0; TEL.sum = 0; TEL.n = 0; TEL.start = Math.floor(now / TEL.ms) * TEL.ms;
    const ext = !!(window.screen && screen.isExtended);
    if (ext && !TEL.extFlag) { TEL.extFlag = true; flag('second_monitor', 'Extended display detected'); } else if (!ext) TEL.extFlag = false;
    flushTelemetry();
  }
  async function flushTelemetry() {
    if (TEL.busy || !TEL.pending.length || !E.sid) return; TEL.busy = true;
    const rows = TEL.pending.slice(0, 20);
    try { const { error } = await sb.rpc('rpc_telemetry', { p_session: E.sid, p_rows: rows }); if (!error) TEL.pending.splice(0, rows.length); } catch (_) { /* retry next time */ } finally { TEL.busy = false; }
  }

  /* ---------- camera attention checks (all analysis happens on the employee's own computer) ---------- */
  const AT = { ready: false, loading: false, failed: null, busy: false, last: 0, errs: 0, prev: null, sm: null, lf: null, lm: null, lc: null, info: null };
  function initAttention() {
    const away = cs().attn_away_s || 15;
    AT.sm = AttnCore.makeAttention({ away, look: cs().attn_look_s || 20 });
    AT.lf = AttnCore.makeLatch(Math.max(30, away * 6) * 1000, 20000);   // frozen image
    AT.lm = AttnCore.makeLatch(Math.max(6, Math.round(away * 0.7)) * 1000, 20000);   // more than one face
    AT.lc = AttnCore.makeLatch(Math.max(6, Math.round(away * 0.5)) * 1000, 10000);   // covered / dark
  }
  async function loadDetector() {
    if (AT.ready || AT.loading) return; AT.loading = true;
    try {
      await loadScript('vendor/face-api.js'); const fa = window.faceapi;
      try { await fa.tf.setBackend('webgl'); } catch (_) { await fa.tf.setBackend('cpu'); }
      await fa.tf.ready();
      await Promise.all([fa.nets.tinyFaceDetector.loadFromUri('vendor/models'), fa.nets.faceLandmark68TinyNet.loadFromUri('vendor/models')]);
      AT.ready = true;
    } catch (e) { AT.failed = String((e && e.message) || e); reportAttention('unavailable', 'Detector failed to load: ' + AT.failed, 0); }
    AT.loading = false; renderAttn();
  }
  async function camCanvas(w) {
    const t = E.cam && E.cam.getVideoTracks()[0]; if (!t || t.readyState !== 'live') return null;
    const cv = AT.cv || (AT.cv = document.createElement('canvas')); const h = Math.round(w * 0.75); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    try {   // grabFrame reads the camera directly, so it keeps working when this tab is in the background
      if ('ImageCapture' in window) { if (!AT.ic || AT.ic.track !== t) AT.ic = new ImageCapture(t); const bmp = await AT.ic.grabFrame(); ctx.drawImage(bmp, 0, 0, w, h); if (bmp.close) bmp.close(); return cv; }
    } catch (_) { /* fall back to the video element */ }
    if (E.camVideo && E.camVideo.readyState >= 2) { ctx.drawImage(E.camVideo, 0, 0, w, h); return cv; }
    return null;
  }
  function smallGray(cv) {
    const s = AT.small || (AT.small = document.createElement('canvas')); s.width = 32; s.height = 24;
    const c = s.getContext('2d', { willReadFrequently: true }); c.drawImage(cv, 0, 0, 32, 24);
    const d = c.getImageData(0, 0, 32, 24).data; const g = new Float32Array(32 * 24);
    for (let i = 0; i < g.length; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
    return g;
  }
  async function detectOnce(now) {
    const t0 = performance.now(); const cv = await camCanvas(320); if (!cv) return;
    const gray = smallGray(cv); const luma = AttnCore.meanLuma(gray); const diff = AT.prev ? AttnCore.meanAbsDiff(AT.prev, gray) : null; AT.prev = gray;
    const fa = window.faceapi;
    const faces = await fa.detectAllFaces(cv, new fa.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 })).withFaceLandmarks(true);
    let obs = 'none', yaw = null;
    if (faces.length) {
      const main = faces.reduce((a, b) => (b.detection.box.area > a.detection.box.area ? b : a));
      yaw = AttnCore.yawRatio(main.landmarks.positions); obs = AttnCore.classifyFace(main.landmarks.positions);
    }
    // head down (writing, reading a book): no face but the screen is in use -> not "away". Capped so a camera pointed at the ceiling cannot hide.
    if (obs === 'none' && luma >= 14 && E.lastAct && now - E.lastAct < (CFG.idleMs || 300000)) { AT.downSince = AT.downSince || now; obs = (now - AT.downSince > (window.__downMax || 600) * 1000) ? 'none' : 'down'; } else AT.downSince = 0;
    AT.info = { obs, faces: faces.length, luma: Math.round(luma), diff: diff == null ? null : +diff.toFixed(3), yaw: yaw == null ? null : +yaw.toFixed(2), at: now };
    if (AT.lf.step(diff != null && diff < 0.05, now)) flag('camera_frozen', 'Camera image has not changed for a long time (photo or video loop?)', true);
    if (AT.lm.step(faces.length >= 2, now)) flag('multiple_faces', faces.length + ' faces in view', true);
    if (AT.lc.step(luma < 14 && faces.length === 0, now)) flag('camera_covered', 'Camera image is dark (covered?)', true);
    const r = AT.sm.step(obs, now);
    if (r.changed) {
      const detail = r.state === 'away' ? `Not in front of the camera for ${r.agoSec}+ s` : r.state === 'looking_away' ? `Head turned away for ${r.agoSec}+ s` : (r.prev === 'away' ? 'Back in front of the camera' : 'Facing the screen again');
      reportAttention(r.state, detail, r.agoSec);
    }
    AT.avg = AT.avg ? AT.avg * 0.7 + (performance.now() - t0) * 0.3 : performance.now() - t0;
    AT.gap = AT.avg > 1000 ? 5800 : AT.avg > 500 ? 3800 : 1800;   // slow computer: check less often instead of making it lag
    renderAttn();
  }
  async function reportAttention(state, detail, ago) {
    renderAttn();
    if (!E.sid) return;
    const { data: id, error } = await sb.rpc('rpc_attention', { p_session: E.sid, p_state: state, p_detail: detail || null, p_ago: ago || 0 });
    if (!error && id && (state === 'away' || state === 'looking_away')) takeEvidence(id, 'attention_' + state);
  }
  function attnTick(now) {
    if (!me.camera_required || !AT.sm) return;
    const bad = AT.sm.state !== 'ok';
    if (bad && (E.state === 'lunch' || !E.cam)) { AT.sm.reset(); reportAttention('ok', E.state === 'lunch' ? 'Lunch started' : 'Camera stopped', 0); return; }
    if (!AT.ready || AT.busy || !E.cam || E.state === 'lunch' || now - AT.last < (AT.gap || 1800)) return;
    AT.last = now; AT.busy = true;
    detectOnce(now).then(() => { AT.errs = 0; }).catch((e) => {
      if (++AT.errs >= 5 && !AT.failed) { AT.failed = String((e && e.message) || e); AT.ready = false; reportAttention('unavailable', 'Detector stopped: ' + AT.failed, 0); renderAttn(); }
    }).finally(() => { AT.busy = false; });
  }
  function checkCamLabel() {
    const t = E.cam && E.cam.getVideoTracks()[0]; if (!t || t === S.camTrack) return;
    S.camTrack = t; S.camLabel = t.label || '';
    if (AttnCore.VIRTUAL_CAM_RE.test(S.camLabel)) flag('virtual_camera', S.camLabel, true);
  }

  /* ---------- what the employee sees ---------- */
  function renderAttn() {
    const pill = $('eAttn'); if (!pill) return; const req = !!(me && me.camera_required);
    pill.classList.toggle('hidden', !req); if (!req) return;
    const st = AT.failed ? 'unavailable' : (AT.sm ? AT.sm.state : 'ok');
    const m = { ok: ['active', 'Camera check: OK'], away: ['offline', 'Camera check: away'], looking_away: ['late', 'Camera check: looking away'], unavailable: ['pending', 'Camera check: unavailable'] }[st];
    pill.className = 'pill ' + m[0]; pill.textContent = (AT.ready || AT.failed) ? m[1] : 'Camera check: loading…';
    $('eAttnBanner').innerHTML = (st === 'away' || st === 'looking_away') ? `<div class="alert warn">${st === 'away' ? 'You appear to be away from the camera.' : 'You appear to be looking away from the screen.'} Your manager has been alerted.</div>` : '';
  }
  function renderEmpStrict() {
    if (!isEmp()) return;
    const wants = !!(me.record_screen || (me.record_camera && me.camera_required)); const rec = $('eRec'); if (!rec) return;
    const active = Object.keys(REC.parts).length > 0;
    rec.className = 'pill ' + (active ? 'lost' : 'pending') + (wants ? '' : ' hidden');
    rec.textContent = active ? '● Recording' : (E.state === 'lunch' && !cs().record_lunch ? 'Recording paused (lunch)' : 'Recording starts when you share');
    renderAttn(); renderIdleBtn();
  }

  /* ---------- wiring ---------- */
  async function initEmployee() {
    if (!isEmp()) return;
    initAttention(); startTelemetry();
    $('ePolicy').onclick = viewPolicy; $('eIdleBtn').onclick = enableIdle;
    renderEmpStrict();
    try { const q = await navigator.permissions.query({ name: 'idle-detection' }); if (q.state === 'granted') enableIdle(); } catch (_) { /* not supported */ }
    if (me.camera_required) loadDetector();
    await ensurePolicy();
    if (me.camera_required) reportAttention('ok', 'Session start', 0);   // closes a period a previous session left open
    renderEmpStrict();
  }
  on('employee:ready', () => initEmployee());
  on('streams', () => { if (!isEmp() || !AT.sm) return; checkCamLabel(); syncRecorders(); renderEmpStrict(); });
  on('tick', (now) => {
    if (!isEmp() || !TEL.started) return;
    try {
      if (S.idle && S.sysIdle === false && E.state !== 'lunch') E.lastAct = now;
      syncRecorders(); telTick(now); attnTick(now);
      if (now % 5000 < 1000) renderEmpStrict();
    } catch (e) { console.warn('strict tick', e); }
  });

  /* =====================================================================
     MANAGER SIDE
     ===================================================================== */

  /* ---------- pop-up alerts ---------- */
  const AL = { ctx: null, seen: new Set(), snooze: 0, flash: null, last: {}, dismissed: {}, base: document.title, raised: 0, beeps: 0 };
  const ALERTS = {
    attention_away: ['high', (n) => `${n} is not in front of the camera`],
    attention_looking_away: ['med', (n) => `${n} is looking away from the screen`],
    camera_covered: ['high', (n) => `${n}'s camera is covered or dark`],
    camera_frozen: ['high', (n) => `${n}'s camera image is frozen (photo or video loop?)`],
    virtual_camera: ['high', (n, e) => `${n} is using a virtual camera (${e.detail || 'unknown'})`],
    multiple_faces: ['med', (n) => `More than one person is in front of ${n}'s camera`],
    camera_stopped: ['high', (n) => `${n} turned the camera off`],
    share_stopped: ['high', (n) => `${n} stopped sharing the screen`],
    wrong_surface: ['med', (n) => `${n} tried to share a window instead of the whole screen`],
    second_monitor: ['med', (n) => `${n} connected a second monitor`],
    tab_closed: ['med', (n) => `${n} closed or refreshed the page`],
    screen_locked: ['med', (n) => `${n} locked the computer screen`],
    camera_denied: ['med', (n) => `${n} blocked camera access`],
    recording_failed: ['med', (n) => `Recording problem on ${n}'s computer`],
    lost: ['high', (n) => `${n}: connection lost (page closed, computer asleep or no internet)`]
  };
  const alertsOn = () => { try { return localStorage.getItem('alertsOn') === '1' && 'Notification' in window && Notification.permission === 'granted'; } catch (_) { return false; } };
  function beep(sev) {
    if (!alertsOn() || Date.now() < AL.snooze) return;
    try {
      AL.ctx = AL.ctx || new (window.AudioContext || window.webkitAudioContext)(); if (AL.ctx.state === 'suspended') AL.ctx.resume();
      const t0 = AL.ctx.currentTime; (sev === 'high' ? [880, 660, 880, 660] : [740, 740]).forEach((f, i) => {
        const o = AL.ctx.createOscillator(), g = AL.ctx.createGain(); o.type = 'square'; o.frequency.value = f; g.gain.value = 0.08; o.connect(g); g.connect(AL.ctx.destination); o.start(t0 + i * 0.2); o.stop(t0 + i * 0.2 + 0.15);
      });
      AL.beeps++;
    } catch (_) { /* ignore */ }
  }
  function desktopNotify(title, body, empId, tag, sev) {
    if (!alertsOn() || (!document.hidden && document.hasFocus())) return;   // the in-page toast is enough when you are looking at the console
    try { const n = new Notification(title, { body, tag, renotify: true, requireInteraction: sev === 'high' }); n.onclick = () => { try { window.focus(); } catch (_) { /* ignore */ } watchEmp(empId); n.close(); }; } catch (_) { /* ignore */ }
  }
  function flashTitle(msg) {
    if (!document.hidden) return; clearInterval(AL.flash); let on = true;
    AL.flash = setInterval(() => { document.title = on ? '⚠ ' + msg : AL.base; on = !on; }, 1000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearInterval(AL.flash); document.title = AL.base; } });
  /* unseen-alert count: shown in the tab title "(2) ..." and, when the console is installed as an app, as a number on the taskbar icon */
  AL.title = AL.base; AL.missedN = 0;
  function updateBadge() {
    const n = ($('alertHost') ? $('alertHost').querySelectorAll('.toast').length : 0) + AL.missedN + (AL.chatN || 0);
    AL.base = (n ? '(' + n + ') ' : '') + AL.title; if (!AL.flash || !document.hidden) document.title = AL.base;
    try { if (n) navigator.setAppBadge && navigator.setAppBadge(n); else navigator.clearAppBadge && navigator.clearAppBadge(); } catch (_) { /* ignore */ }
  }
  window.strictChat = { badge(n) { AL.chatN = n; updateBadge(); }, beep() { try { beep('med'); } catch (_) { /* ignore */ } } };   // used by chat.js
  if ($('alertHost')) new MutationObserver(updateBadge).observe($('alertHost'), { childList: true });
  function watchEmp(empId) { selectEmp(empId).then(() => { const b = document.querySelector('#tabs [data-t=live]'); if (b) b.click(); try { window.focus(); } catch (_) { /* ignore */ } }); }
  function dismissFor(empId, prefix) { document.querySelectorAll('#alertHost .toast').forEach((t) => { if (t.dataset.emp === empId && t.dataset.kind.startsWith(prefix)) t.remove(); }); }
  function raise(emp, e, spec) {
    const [sev, fmt] = spec; const title = fmt(emp.full_name, e); const host = $('alertHost'); const key = emp.id + ':' + e.kind;
    let t = host.querySelector(`[data-key="${key}"]`); const when = e.ts ? fmtS(e.ts) : fmtS(Date.now());
    if (!t) {
      t = document.createElement('div'); t.className = 'toast ' + sev; t.dataset.key = key; t.dataset.emp = emp.id; t.dataset.kind = e.kind;
      t.innerHTML = '<b class="tt"></b><span class="muted tw"></span><div class="row"><button data-act="watch">Watch now</button><button class="ghost" data-act="dismiss">Dismiss</button><button class="ghost" data-act="snooze">Mute sound 5 min</button></div>';
      host.prepend(t);
    }
    t.querySelector('.tt').textContent = title; t.querySelector('.tw').textContent = 'at ' + when;
    AL.raised++; beep(sev); desktopNotify('⚠ ' + title, 'Aarviko Workforce · ' + when, emp.id, 'attn-' + key, sev); flashTitle(title);
  }
  $('alertHost').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]'); if (!b) return; const t = b.closest('.toast');
    const pr = (M.all[t.dataset.emp] || {}).p; if (b.dataset.act !== 'snooze') AL.dismissed[t.dataset.key] = pr ? pr.attention_since : null;
    if (b.dataset.act === 'dismiss') t.remove();
    else if (b.dataset.act === 'snooze') { AL.snooze = Date.now() + 5 * 60000; b.textContent = 'Sound muted'; b.disabled = true; }
    else if (b.dataset.act === 'watch') { watchEmp(t.dataset.emp); t.remove(); }
  });
  // a "Dismiss all" shortcut when several alerts are stacked
  new MutationObserver(() => {
    const host = $('alertHost'), ts = host.querySelectorAll('.toast'); let b = host.querySelector('#dismissAll');
    if (ts.length >= 2 && !b) {
      b = document.createElement('button'); b.id = 'dismissAll'; b.className = 'ghost';
      b.onclick = () => { host.querySelectorAll('.toast').forEach((t) => { const pr = (M.all[t.dataset.emp] || {}).p; if (t.dataset.key) AL.dismissed[t.dataset.key] = pr ? pr.attention_since : null; t.remove(); }); };
      host.prepend(b);
    }
    if (b) { if (ts.length < 2) b.remove(); else b.textContent = `Dismiss all (${ts.length})`; }
  }).observe($('alertHost'), { childList: true });
  function onAlertEvent(e) {
    const emp = M.emps.find((x) => x.id === e.user_id); if (!emp || !emp.alert_popups) return;
    if (AL.seen.has(e.id)) return; AL.seen.add(e.id);
    if (Date.now() - new Date(e.ts).getTime() > 3 * 60000) return;
    if (e.kind === 'attention_ok') {
      dismissFor(emp.id, 'attention');
      const t = document.createElement('div'); t.className = 'toast ok'; t.dataset.emp = emp.id; t.dataset.kind = 'ok';
      t.innerHTML = '<b class="tt"></b><span class="muted">dismisses itself</span>'; t.querySelector('.tt').textContent = `${emp.full_name} is back in front of the screen`;
      $('alertHost').prepend(t); setTimeout(() => t.remove(), 8000); return;
    }
    const spec = ALERTS[e.kind]; if (spec) { raise(emp, e, spec); scheduleAck(); }
  }
  let ackTimer = null;
  function scheduleAck() { if (document.hidden) return; clearTimeout(ackTimer); ackTimer = setTimeout(ackAlerts, 4000); }
  async function ackAlerts() { const { error } = await sb.rpc('rpc_ack_alerts'); if (!error) { me.alerts_seen_until = new Date().toISOString(); renderMissed([]); } }
  on('event:new', onAlertEvent);
  async function enableAlerts() {
    try { AL.ctx = AL.ctx || new (window.AudioContext || window.webkitAudioContext)(); await AL.ctx.resume(); } catch (_) { /* ignore */ }
    let perm = 'denied'; try { perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission; } catch (_) { /* ignore */ }
    if (perm === 'granted') { try { localStorage.setItem('alertsOn', '1'); } catch (_) { /* ignore */ } beep('med'); try { new Notification('Pop-up alerts are on', { body: 'You will see alerts like this when an employee leaves the camera, stops sharing, and so on.', tag: 'attn-test' }); } catch (_) { /* ignore */ } }
    else alert('Your browser blocked notifications. Click the lock icon next to the address bar, set Notifications to Allow, then try again.');
    renderAlertState();
  }
  function renderAlertState() {
    const on = alertsOn(); const b = $('alertBtn'); if (b) b.textContent = on ? '🔔 Pop-up alerts: ON' : '🔔 Enable pop-up alerts';
    const need = (M.emps || []).some((x) => x.alert_popups);
    $('alertState').innerHTML = need && !on ? '<div class="alert warn">Pop-up alerts are OFF. Click "Enable pop-up alerts" at the top so you are notified even when this tab is in the background. Keep this tab open (Chrome: Settings, Performance, "Always keep these sites active").</div>' : '';
  }
  async function loadMissed() {
    const pe = (M.emps || []).filter((x) => x.alert_popups); if (!pe.length) { renderMissed([]); return; }
    const since = new Date(Math.max(me.alerts_seen_until ? +new Date(me.alerts_seen_until) : 0, Date.now() - 24 * 3600e3)).toISOString();
    const { data } = await sb.from('events').select('*').in('user_id', pe.map((x) => x.id)).in('kind', Object.keys(ALERTS).filter((k) => k !== 'lost')).gt('ts', since).order('ts', { ascending: false }).limit(60);
    renderMissed(data || []);
  }
  function renderMissed(rows) {
    const box = $('missedBox'); if (!box) return; AL.missedN = rows.length; updateBadge();
    if (!rows.length) { box.innerHTML = ''; return; }
    const nm = Object.fromEntries((M.emps || []).map((x) => [x.id, x.full_name]));
    box.innerHTML = `<div class="card" style="border-color:var(--warn);margin-bottom:12px"><div class="row"><h3>Alerts you have not seen (${rows.length})</h3><span class="sp"></span><button id="missedAck" class="ghost">Mark all as seen</button></div><div class="feed" style="margin-top:8px;max-height:180px">${rows.map((e) => `<div><time>${fmtS(e.ts)}</time><span><b>${esc(nm[e.user_id] || '')}</b>: ${esc(EVT[e.kind] || e.kind)} <span class="muted">${esc(e.detail || '')}</span></span></div>`).join('')}</div></div>`;
    $('missedAck').onclick = ackAlerts;
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && M.emps && M.emps.length) loadMissed(); });
  $('alertBtn').onclick = enableAlerts;
  document.addEventListener('click', () => { if (AL.ctx && AL.ctx.state === 'suspended') AL.ctx.resume(); });

  /* ---------- live console additions: attention, distracted time, recording status, connection-lost alerts ---------- */
  const RS = { id: null, at: 0, rows: [] };
  async function fetchRecStatus() {
    if (!M.emp || !(M.emp.record_screen || M.emp.record_camera)) return;
    const id = M.emp.id; if (RS.id === id && Date.now() - RS.at < 25000) return; RS.id = id; RS.at = Date.now();
    const { data } = await sb.from('recordings').select('kind,started_at,ended_at').eq('user_id', id).in('kind', ['screen', 'camera']).gte('started_at', dayStart(todayIST()).toISOString()).order('ended_at', { ascending: false }).limit(60);
    RS.rows = data || []; if (M.tab === 'live') renderStrictTiles();
  }
  function renderStrictTiles() {
    if (!M.emp) return; const p = M.pres; const tile = (k, v, sub = '') => `<div class="card tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
    let html = ''; document.querySelectorAll('#mTiles [data-strict]').forEach((n) => n.remove());
    if (M.emp.camera_required) {
      const att = (p && p.attention) || 'ok', since = p && p.attention_since; const bad = att === 'away' || att === 'looking_away';
      const lbl = { ok: 'Attentive', away: 'AWAY', looking_away: 'Looking away', unavailable: 'Not checked' }[att] || att;
      const dist = ((M.att && M.att.distracted_seconds) || 0) + (bad && since ? Math.max(0, (Date.now() - new Date(since)) / 1000) : 0);
      html += tile('Attention', `<span class="pill ${att === 'ok' ? 'active' : att === 'unavailable' ? 'pending' : 'offline'}">${lbl}</span>`, att === 'ok' ? 'in front of the camera' : att === 'unavailable' ? 'camera check could not run' : 'since ' + fmtT(since));
      html += tile('Distracted today', dur(dist), 'away or looking away');
    }
    if (M.emp.record_screen || M.emp.record_camera) {
      const last = RS.rows[0]; const mins = Math.round(RS.rows.filter((r) => r.kind === 'screen').reduce((s, r) => s + (new Date(r.ended_at) - new Date(r.started_at)) / 60000, 0));
      const stale = last && p && p.sharing && Date.now() - new Date(last.ended_at) > ((cs().rec_segment_s || 120) * 2 + 90) * 1000;
      html += tile('Recording', last ? `<span class="pill ${stale ? 'late' : 'active'}">${stale ? 'Gap?' : 'On'}</span>` : '<span class="pill pending">None yet</span>', last ? `${mins} min of screen today, last saved ${fmtT(last.ended_at)}` : 'saved in 2-minute segments');
    }
    if (html) { const w = document.createElement('div'); w.style.display = 'contents'; w.dataset.strict = '1'; w.innerHTML = html; $('mTiles').appendChild(w); }
  }
  on('live:render', () => {
    renderStrictTiles(); fetchRecStatus(); renderAlertState();
    (M.emps || []).filter((x) => x.alert_popups).forEach((x) => {
      const d = M.all[x.id] || {}; const st = statusOf(d.p, d.a).k; const prev = AL.last[x.id]; AL.last[x.id] = st;
      if (st === 'lost' && prev && prev !== 'lost') raise(x, { id: 'lost:' + Date.now(), kind: 'lost', ts: new Date().toISOString() }, ALERTS.lost);
      if (prev === 'lost' && st !== 'lost') dismissFor(x.id, 'lost');
      const pa = d.p && d.p.attention;   // already away when the console was opened (or the alert event was missed)
      if ((pa === 'away' || pa === 'looking_away') && st !== 'lost') {
        const kind = 'attention_' + pa, key = x.id + ':' + kind;
        if (!document.querySelector(`#alertHost [data-key="${key}"]`) && AL.dismissed[key] !== d.p.attention_since) raise(x, { id: 'ongoing:' + key, kind, ts: d.p.attention_since }, ALERTS[kind]);
      } else if (pa === 'ok') dismissFor(x.id, 'attention');
    });
  });

  /* ---------- recordings tab ---------- */
  const RM = { rows: [], urls: [], lastAudit: 0, tl: null };
  const vids = () => RM.rows.filter((x) => x.kind === 'screen' || x.kind === 'camera');
  async function loadRecordings() {
    if (!M.emp) return; $('recWho').textContent = M.emp.full_name; if (!$('recDate').value) $('recDate').value = todayIST();
    const day = $('recDate').value, a = dayStart(day), b = new Date(a.getTime() + 864e5);
    const [r, u] = await Promise.all([
      sb.from('recordings').select('*').eq('user_id', M.emp.id).gte('started_at', a.toISOString()).lt('started_at', b.toISOString()).order('started_at'),
      sb.rpc('rpc_storage_usage')
    ]);
    RM.rows = r.data || []; const us = u.data;
    $('recMeter').textContent = us ? `Storage used by all recordings: ${bytesFmt(us.total_bytes)} in ${us.files} files (oldest ${us.oldest ? fmtD(us.oldest) : '-'}). Kept for ${cs().retention_days || 14} days, then deleted.` : '';
    const v = vids();
    $('recInfo').textContent = v.length ? 'Click the bar below (or a row) to play from that moment. Screen and camera play together and continue automatically.' : 'No recordings for this day yet. Recordings appear after an employee has accepted the policy and shared their screen.';
    $('recTable').innerHTML = '<tr><th>From</th><th>To</th><th>Type</th><th>Size</th><th></th></tr>' + v.map((x) => `<tr><td>${fmtS(x.started_at)}</td><td>${fmtS(x.ended_at)}</td><td>${x.kind}</td><td>${bytesFmt(x.bytes)}</td><td><button class="ghost" data-t="${+new Date(x.started_at)}">Play</button></td></tr>`).join('');
    $('recTable').querySelectorAll('button').forEach((bt) => { bt.onclick = () => playAt(+bt.dataset.t); });
    drawRecTimeline(); await renderEvidence();
  }
  function drawRecTimeline() {
    const cv = $('recTl'), dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = 60; cv.width = w * dpr; cv.height = h * dpr; const c = cv.getContext('2d'); c.scale(dpr, dpr);
    c.fillStyle = '#3a4556'; c.fillRect(0, 0, w, h); const all = RM.rows; if (!all.length) { RM.tl = null; return; }
    const t0 = Math.min(...all.map((x) => +new Date(x.started_at))) - 5 * 60000, t1 = Math.max(...all.map((x) => +new Date(x.ended_at || x.started_at))) + 5 * 60000; RM.tl = { t0, t1, w };
    const X = (t) => ((t - t0) / (t1 - t0)) * w;
    all.forEach((x) => { const a = +new Date(x.started_at), b = +new Date(x.ended_at || x.started_at); if (x.kind === 'screen') { c.fillStyle = '#2ea66a'; c.fillRect(X(a), 4, Math.max(2, X(b) - X(a)), 22); } else if (x.kind === 'camera') { c.fillStyle = '#4f8cff'; c.fillRect(X(a), 32, Math.max(2, X(b) - X(a)), 22); } else { c.fillStyle = '#e5534b'; c.fillRect(X(a) - 1, 0, 3, h); } });
    c.fillStyle = '#cfd8e3'; c.font = '10px system-ui'; c.fillText(fmtT(t0), 4, 58); c.fillText(fmtT(t1), w - 54, 58);
  }
  $('recTl').addEventListener('click', (ev) => { if (!RM.tl) return; const r = ev.target.getBoundingClientRect(); playAt(RM.tl.t0 + ((ev.clientX - r.left) / r.width) * (RM.tl.t1 - RM.tl.t0)); });
  function fixDuration(el) {
    return new Promise((res) => {
      if (isFinite(el.duration)) return res();
      const done = () => { el.removeEventListener('timeupdate', done); try { el.currentTime = 0; } catch (_) { /* ignore */ } res(); };
      el.addEventListener('timeupdate', done); try { el.currentTime = 1e7; } catch (_) { /* ignore */ } setTimeout(res, 3000);
    });
  }
  async function loadSeg(el, seg, t) {
    const { data, error } = await sb.storage.from('recordings').createSignedUrl(seg.path, 3600); if (error) throw error;
    const blob = await (await fetch(data.signedUrl)).blob(); const url = URL.createObjectURL(blob); RM.urls.push(url); if (RM.urls.length > 8) URL.revokeObjectURL(RM.urls.shift());
    el.src = url; await new Promise((res) => { el.onloadedmetadata = res; setTimeout(res, 4000); }); await fixDuration(el);
    const off = Math.max(0, (t - +new Date(seg.started_at)) / 1000); try { el.currentTime = isFinite(el.duration) ? Math.min(off, Math.max(0, el.duration - 0.05)) : off; } catch (_) { /* ignore */ }
    el._seg = seg;
  }
  async function playAt(t) {
    const v = vids(); const pick = (kind) => { const l = v.filter((x) => x.kind === kind); return l.find((x) => t >= +new Date(x.started_at) && t <= +new Date(x.ended_at)) || l.find((x) => +new Date(x.started_at) > t) || null; };
    const s = pick('screen'), c = pick('camera'); if (!s && !c) { $('recInfo').textContent = 'No recording at that time.'; return; }
    $('recPlayer').classList.toggle('dual', !!c); $('rpCam').classList.toggle('hidden', !c);
    try {
      const sv = $('recScreen'), cv = $('recCam'); const rate = +$('recSpeed').value || 1;
      if (s) await loadSeg(sv, s, t); else { sv.removeAttribute('src'); sv._seg = null; }
      if (c) await loadSeg(cv, c, Math.max(t, +new Date(c.started_at))); else { cv.removeAttribute('src'); cv._seg = null; }
      sv.playbackRate = cv.playbackRate = rate; if (s) await sv.play().catch(() => {}); if (c) await cv.play().catch(() => {});
      $('recInfo').textContent = `Playing from ${fmtS(Math.max(t, +new Date((s || c).started_at)))}`;
    } catch (e) { $('recInfo').textContent = 'Could not load the recording: ' + ((e && e.message) || e); }
    if (Date.now() - RM.lastAudit > 60000) { RM.lastAudit = Date.now(); fire(sb.rpc('rpc_audit', { p_action: 'view_recording', p_target: M.emp.id, p_detail: `${$('recDate').value} ${fmtT(t)}` })); }
  }
  (function wirePlayer() {
    const sv = $('recScreen'), cv = $('recCam');
    sv.addEventListener('timeupdate', () => {
      const s = sv._seg, c = cv._seg; if (!s || !c || !isFinite(cv.duration)) return;
      const want = (+new Date(s.started_at) + sv.currentTime * 1000 - +new Date(c.started_at)) / 1000;
      if (want >= 0 && want <= cv.duration && Math.abs(cv.currentTime - want) > 0.9) { try { cv.currentTime = want; } catch (_) { /* ignore */ } }
    });
    sv.addEventListener('play', () => { if (cv._seg) cv.play().catch(() => {}); });
    sv.addEventListener('pause', () => cv.pause());
    sv.addEventListener('ended', () => { const s = sv._seg; if (s) playAt(+new Date(s.ended_at) + 500); });
    $('recSpeed').onchange = () => { sv.playbackRate = cv.playbackRate = +$('recSpeed').value; };
  })();
  async function renderEvidence() {
    const ev = RM.rows.filter((x) => x.kind.startsWith('evidence_')); const g = $('recEvidence');
    if (!ev.length) { g.innerHTML = '<span class="muted">No evidence pictures for this day.</span>'; return; }
    const { data } = await sb.storage.from('recordings').createSignedUrls(ev.map((x) => x.path), 3600); const map = Object.fromEntries((data || []).map((d) => [d.path, d.signedUrl]));
    g.innerHTML = ev.map((x) => `<figure><img loading="lazy" data-full="${esc(map[x.path] || '')}" src="${esc(map[x.path] || '')}"><figcaption>${fmtS(x.started_at)} · ${x.kind === 'evidence_camera' ? 'camera' : 'screen'}<br><span class="muted">${esc((x.note || '').replace('attention_', ''))}</span></figcaption></figure>`).join('');
    g.querySelectorAll('img').forEach((i) => { i.onclick = () => { $('lbImg').src = i.dataset.full; $('lbModal').classList.remove('hidden'); }; });
  }
  $('lbModal').onclick = () => $('lbModal').classList.add('hidden');
  $('recDate').onchange = loadRecordings;
  async function pruneOld() {
    const days = cs().retention_days || 14; const cutoff = new Date(Date.now() - days * 864e5).toISOString(); let total = 0;
    for (let round = 0; round < 6; round++) {
      const { data } = await sb.from('recordings').select('id,path').lt('started_at', cutoff).limit(200); if (!data || !data.length) break;
      const rm = await sb.storage.from('recordings').remove(data.map((r) => r.path)); if (rm.error) break;
      await sb.from('recordings').delete().in('id', data.map((r) => r.id)); total += data.length;
    }
    if (total) fire(sb.rpc('rpc_audit', { p_action: 'recordings_pruned', p_detail: `${total} files older than ${days} days` }));
    return total;
  }
  $('recPrune').onclick = async () => { $('recPrune').disabled = true; const n = await pruneOld(); $('recPrune').disabled = false; $('recInfo').textContent = `Deleted ${n} recording files older than ${cs().retention_days || 14} days.`; loadRecordings(); };

  /* ---------- reports tab ---------- */
  const csv = (rows, cols) => { const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`; return cols.join(',') + '\n' + rows.map((r) => cols.map((c) => q(r[c])).join(',')).join('\n'); };
  const download = (name, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
  const RP = { events: [], tel: [], att: null, day: '' };
  async function loadReports() {
    if (!M.emp) return; $('repWho').textContent = M.emp.full_name; if (!$('repDate').value) $('repDate').value = todayIST();
    const day = $('repDate').value, a = dayStart(day), b = new Date(a.getTime() + 864e5), id = M.emp.id, A = a.toISOString(), B = b.toISOString();
    const [ev, tel, att, rec, acc, aud, brk] = await Promise.all([
      sb.from('events').select('*').eq('user_id', id).gte('ts', A).lt('ts', B).order('ts'),
      sb.from('telemetry').select('*').eq('user_id', id).gte('bucket', A).lt('bucket', B).order('bucket'),
      sb.from('attendance').select('*').eq('user_id', id).eq('work_date', day).maybeSingle(),
      sb.from('recordings').select('id,kind,started_at,ended_at,path,bytes,note').eq('user_id', id).gte('started_at', A).lt('started_at', B).order('started_at'),
      sb.from('policy_acceptances').select('*').eq('user_id', id).order('accepted_at', { ascending: false }),
      sb.from('audit_log').select('*').order('ts', { ascending: false }).limit(60),
      sb.from('breaks').select('*').eq('user_id', id).eq('work_date', day)
    ]);
    const events = ev.data || [], tl = tel.data || [], at = att.data, recs = rec.data || [], br = brk.data || [];
    Object.assign(RP, { events, tel: tl, att: at, day });
    // summary
    const lunch = br.filter((x) => x.kind === 'lunch').reduce((s, x) => s + ((x.end_at ? new Date(x.end_at) : new Date()) - new Date(x.start_at)) / 1000, 0);
    const endMs = at ? (at.logout_at ? +new Date(at.logout_at) : Math.min(Date.now(), b.getTime())) : 0;
    const worked = at ? (endMs - +new Date(at.login_at)) / 1000 - lunch : 0;
    const high = events.filter((e) => SEV[e.kind] === 'high').length, med = events.filter((e) => SEV[e.kind] === 'med').length;
    const bucketS = tl.length > 1 ? Math.max(5, Math.round((+new Date(tl[1].bucket) - +new Date(tl[0].bucket)) / 1000)) : (cs().telemetry_s || 60);
    const notShare = tl.filter((r) => r.sharing === false).length, camOff = M.emp.camera_required ? tl.filter((r) => r.camera === false).length : 0;
    const expected = at ? Math.max(0, Math.round(((endMs - +new Date(at.login_at)) / 1000 - lunch) / bucketS)) : 0; const missing = at && tl.length ? Math.max(0, expected - tl.length) : 0;
    const recMin = (k) => Math.round(recs.filter((r) => r.kind === k).reduce((s, r) => s + (new Date(r.ended_at) - new Date(r.started_at)) / 60000, 0));
    const tile = (k, v, sub = '') => `<div class="card tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
    $('repTiles').innerHTML =
      tile('Login / logout', at ? `${fmtT(at.login_at)} - ${at.logout_at ? fmtT(at.logout_at) : '...'}` : '-', at && at.late ? 'late login' : at ? 'on time' : 'no login') +
      tile('Net working time', dur(worked)) + tile('Active', dur(at ? at.active_seconds : 0), 'screen or keyboard activity') + tile('Idle', dur(at ? at.idle_seconds : 0), 'no activity or not sharing') +
      (M.emp.camera_required ? tile('Distracted', dur(at ? at.distracted_seconds || 0 : 0), 'away or looking away') : '') +
      tile('Alerts', `${high} serious / ${med} medium`, 'see the list below') +
      tile('Not monitored', `${Math.round(((notShare + camOff + missing) * bucketS) / 60)} min`, `screen off ${Math.round(notShare * bucketS / 60)}m${M.emp.camera_required ? ', camera off ' + Math.round(camOff * bucketS / 60) + 'm' : ''}, no data ${Math.round(missing * bucketS / 60)}m`) +
      tile('Recorded', `${recMin('screen')} min screen`, M.emp.camera_required ? `${recMin('camera')} min camera` : 'camera not required');
    // alerts with evidence
    const evid = recs.filter((r) => r.kind.startsWith('evidence_')); let urls = {};
    if (evid.length) { const { data } = await sb.storage.from('recordings').createSignedUrls(evid.map((x) => x.path), 3600); urls = Object.fromEntries((data || []).map((d) => [d.path, d.signedUrl])); }
    const sevPill = (k) => { const s = SEV[k] || 'low'; return `<span class="pill ${s === 'high' ? 'offline' : s === 'med' ? 'late' : 'pending'}">${s === 'high' ? 'serious' : s === 'med' ? 'medium' : 'info'}</span>`; };
    const thumbs = (e) => evid.filter((x) => { const d = +new Date(x.started_at) - +new Date(e.ts); return d >= -20000 && d <= 90000 && (x.note || '').includes(e.kind.replace('attention_', '')) || (d >= -5000 && d <= 60000 && x.note === e.kind); }).map((x) => `<img class="thumb" data-full="${esc(urls[x.path] || '')}" src="${esc(urls[x.path] || '')}" title="${x.kind === 'evidence_camera' ? 'camera' : 'screen'}">`).join('');
    const derived = []; if (at && at.late) derived.push({ ts: at.login_at, kind: 'late_login', detail: 'Logged in after the grace period' }); if (lunch > (CFG.lunchMin || 60) * 60) derived.push({ ts: br.filter((x) => x.kind === 'lunch').slice(-1)[0].start_at, kind: 'lunch_over', detail: `Lunch ${dur(lunch)} (allowed ${CFG.lunchMin || 60} min)` });
    EVT.late_login = 'Late login'; EVT.lunch_over = 'Lunch over the limit'; SEV.late_login = 'med'; SEV.lunch_over = 'med';
    const viol = events.filter((e) => SEV[e.kind] === 'high' || SEV[e.kind] === 'med').concat(derived).sort((x, y) => +new Date(x.ts) - +new Date(y.ts));
    $('repViol').innerHTML = '<tr><th>Time</th><th></th><th>What happened</th><th>Detail</th><th>Evidence</th></tr>' + (viol.length ? viol.map((e) => `<tr><td>${fmtS(e.ts)}</td><td>${sevPill(e.kind)}</td><td>${esc(EVT[e.kind] || e.kind)}</td><td class="muted" style="white-space:normal">${esc(e.detail || '')}</td><td>${thumbs(e)}</td></tr>`).join('') : '<tr><td colspan="5" class="muted">No alerts on this day.</td></tr>');
    $('repViol').querySelectorAll('img').forEach((i) => { i.onclick = () => { $('lbImg').src = i.dataset.full; $('lbModal').classList.remove('hidden'); }; });
    drawChart(tl, bucketS);
    renderLog();
    $('repPolicy').innerHTML = '<tr><th>Policy version</th><th>Accepted at</th><th>Terms agreed</th><th>Browser</th></tr>' + ((acc.data || []).map((x) => `<tr><td>v${x.version}</td><td>${fmtD(x.accepted_at)} ${fmtS(x.accepted_at)}</td><td class="muted" style="white-space:normal">${x.snapshot ? `screen recorded: ${x.snapshot.record_screen ? 'yes' : 'no'}; camera required: ${x.snapshot.camera_required ? 'yes' : 'no'}; camera recorded: ${x.snapshot.record_camera ? 'yes' : 'no'}; kept ${x.snapshot.retention_days} days` : ''}</td><td class="muted" style="white-space:normal">${esc((x.user_agent || '').slice(0, 70))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Has not accepted the policy yet.</td></tr>');
    const names = Object.fromEntries((M.emps || []).map((x) => [x.id, x.full_name])); names[me.id] = me.full_name;
    $('repAudit').innerHTML = '<tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr>' + ((aud.data || []).map((x) => `<tr><td>${fmtD(x.ts)} ${fmtS(x.ts)}</td><td>${esc(names[x.actor] || 'manager')}</td><td>${esc(x.action)}</td><td class="muted" style="white-space:normal">${esc(x.detail || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Nothing yet.</td></tr>');
  }
  function drawChart(tl, bucketS) {
    const cv = $('repChart'), dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = 90; cv.width = w * dpr; cv.height = h * dpr; const c = cv.getContext('2d'); c.scale(dpr, dpr);
    c.fillStyle = '#3a4556'; c.fillRect(0, 0, w, h); if (!tl.length) { c.fillStyle = '#cfd8e3'; c.font = '12px system-ui'; c.fillText('No activity data for this day yet.', 10, 48); return; }
    const t0 = +new Date(tl[0].bucket), t1 = +new Date(tl[tl.length - 1].bucket) + bucketS * 1000, X = (t) => ((t - t0) / (t1 - t0)) * w; const max = Math.max(1, ...tl.map((r) => r.keys + r.clicks + r.moves + r.scrolls));
    tl.forEach((r) => {
      const x = X(+new Date(r.bucket)), bw = Math.max(1, X(+new Date(r.bucket) + bucketS * 1000) - x), v = r.keys + r.clicks + r.moves + r.scrolls, bh = Math.max(2, (v / max) * 60);
      c.fillStyle = r.state === 'lunch' ? '#4f8cff' : r.state === 'idle' ? '#e0a21f' : '#2ea66a'; c.fillRect(x, 66 - bh, bw, bh);
      if (r.sharing === false || (M.emp.camera_required && r.camera === false)) { c.fillStyle = '#e5534b'; c.fillRect(x, 72, bw, 8); }
      if (r.attention === 'away' || r.attention === 'looking_away') { c.fillStyle = '#ff9f0a'; c.fillRect(x, 82, bw, 6); }
    });
    c.fillStyle = '#cfd8e3'; c.font = '10px system-ui'; c.fillText(fmtT(t0), 4, 12); c.fillText(fmtT(t1), w - 54, 12);
  }
  function renderLog() {
    const f = $('repFilter').value; const rows = RP.events.filter((e) => f === 'all' || (f === 'high' && SEV[e.kind] === 'high') || (f === 'med' && (SEV[e.kind] === 'high' || SEV[e.kind] === 'med')));
    $('repLog').innerHTML = '<tr><th>Time</th><th>Event</th><th>Detail</th></tr>' + (rows.length ? rows.map((e) => `<tr><td>${fmtS(e.ts)}</td><td>${esc(EVT[e.kind] || e.kind)}</td><td class="muted" style="white-space:normal">${esc(e.detail || '')}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">Nothing.</td></tr>');
  }
  $('repFilter').onchange = renderLog; $('repDate').onchange = loadReports;
  $('repCsvEvents').onclick = () => download(`events_${M.emp.full_name}_${RP.day}.csv`, csv(RP.events.map((e) => ({ time_ist: new Date(e.ts).toLocaleString('en-IN', { timeZone: CFG.tz }), kind: e.kind, meaning: EVT[e.kind] || '', detail: e.detail })), ['time_ist', 'kind', 'meaning', 'detail']));
  $('repCsvTel').onclick = () => download(`activity_${M.emp.full_name}_${RP.day}.csv`, csv(RP.tel.map((r) => Object.assign({}, r, { time_ist: new Date(r.bucket).toLocaleString('en-IN', { timeZone: CFG.tz }) })), ['time_ist', 'keys', 'clicks', 'moves', 'scrolls', 'change_pct', 'state', 'attention', 'camera', 'sharing', 'visible', 'sys_idle', 'online', 'recording', 'monitors']));
  $('repCsvAtt').onclick = async () => {
    const m = RP.day.slice(0, 7), [s, e] = monthRange(m); const { data } = await sb.from('attendance').select('*').eq('user_id', M.emp.id).gte('work_date', s).lte('work_date', e).order('work_date');
    download(`attendance_${M.emp.full_name}_${m}.csv`, csv((data || []).map((r) => ({ date: r.work_date, login_ist: new Date(r.login_at).toLocaleTimeString('en-IN', { timeZone: CFG.tz }), logout_ist: r.logout_at ? new Date(r.logout_at).toLocaleTimeString('en-IN', { timeZone: CFG.tz }) : '', late: r.late, active_minutes: Math.round(r.active_seconds / 60), idle_minutes: Math.round(r.idle_seconds / 60), distracted_minutes: Math.round((r.distracted_seconds || 0) / 60) })), ['date', 'login_ist', 'logout_ist', 'late', 'active_minutes', 'idle_minutes', 'distracted_minutes']));
  };

  /* ---------- settings (in the "Settings & holidays" tab) ---------- */
  async function renderStrictSettings() {
    const { data: s } = await sb.from('settings').select('*').eq('id', 1).single(); if (s) CFG.S = s;
    const accs = await sb.from('policy_acceptances').select('user_id,accepted_at,version').eq('version', cs().policy_version || 0);
    const acc = Object.fromEntries((accs.data || []).map((x) => [x.user_id, x.accepted_at]));
    const u = await sb.rpc('rpc_storage_usage');
    const num = (id, v, min, max) => `<input id="${id}" type="number" min="${min}" max="${max}" value="${v}" style="width:90px">`;
    $('strictSettings').innerHTML = `
      <h3>Strict monitoring</h3>
      <div class="row" style="margin:10px 0">
        <label class="f">Away after (seconds)${num('sAway', cs().attn_away_s || 15, 5, 600)}</label>
        <label class="f">Looking away after (seconds)${num('sLook', cs().attn_look_s || 20, 5, 600)}</label>
        <label class="f">Keep recordings (days)${num('sRet', cs().retention_days || 14, 1, 365)}</label>
        <label class="f" style="grid-auto-flow:column;align-items:center;gap:8px"><input id="sLunch" type="checkbox" style="width:auto" ${cs().record_lunch ? 'checked' : ''}> Record during lunch</label>
        <button id="sSave" class="ghost">Save</button><span id="sOk" class="muted"></span>
      </div>
      <div class="muted" style="margin-bottom:8px">${u.data ? `Recordings use ${bytesFmt(u.data.total_bytes)} (${u.data.files} files).` : ''} Policy version ${cs().policy_version || '-'} must be accepted by each employee before they can share their screen.</div>
      <div class="scroll"><table id="sEmps"><tr><th>Employee</th><th>Policy accepted</th><th>Camera required</th><th>Record screen</th><th>Record camera</th><th>Pop-up alerts</th><th></th></tr>${(M.emps || []).map((x) => `<tr data-id="${x.id}"><td><b>${esc(x.full_name)}</b></td><td>${acc[x.id] ? '<span class="pill active">' + fmtD(acc[x.id]) + '</span>' : '<span class="pill offline">not yet</span>'}</td>${['camera_required', 'record_screen', 'record_camera', 'alert_popups'].map((k) => `<td><input type="checkbox" data-k="${k}" style="width:auto" ${x[k] ? 'checked' : ''}></td>`).join('')}<td><button class="ghost" data-save="1">Save</button> <span class="muted ok"></span></td></tr>`).join('')}</table></div>
      <hr style="border:0;border-top:1px solid var(--line);margin:18px 0">`;
    $('sSave').onclick = async () => {
      const v = { attn_away_s: Math.round(+$('sAway').value), attn_look_s: Math.round(+$('sLook').value), retention_days: Math.round(+$('sRet').value), record_lunch: $('sLunch').checked };
      if (!(v.attn_away_s >= 5 && v.attn_away_s <= 600 && v.attn_look_s >= 5 && v.attn_look_s <= 600 && v.retention_days >= 1 && v.retention_days <= 365)) { $('sOk').textContent = 'Check the numbers.'; return; }
      const { error } = await sb.from('settings').update(v).eq('id', 1); if (error) { $('sOk').textContent = error.message; return; }
      Object.assign(CFG.S, v); fire(sb.rpc('rpc_audit', { p_action: 'settings_changed', p_detail: JSON.stringify(v) })); $('sOk').textContent = 'Saved. Applies when employees next log in or reload.'; setTimeout(() => { $('sOk').textContent = ''; }, 5000);
    };
    $('sEmps').querySelectorAll('button[data-save]').forEach((b) => { b.onclick = async () => {
      const tr = b.closest('tr'), id = tr.dataset.id; const g = (k) => tr.querySelector(`[data-k=${k}]`).checked;
      const args = { p_user: id, p_camera_required: g('camera_required'), p_record_screen: g('record_screen'), p_record_camera: g('record_camera'), p_alert_popups: g('alert_popups') };
      const { error } = await sb.rpc('rpc_set_employee_flags', args); const ok = tr.querySelector('.ok');
      if (error) { ok.textContent = error.message; return; }
      const emp = M.emps.find((x) => x.id === id); if (emp) Object.assign(emp, { camera_required: args.p_camera_required, record_screen: args.p_record_screen, record_camera: args.p_record_camera, alert_popups: args.p_alert_popups });
      ok.textContent = 'Saved'; setTimeout(() => { ok.textContent = ''; }, 4000); renderAlertState();
    }; });
  }

  /* ---------- manager wiring ---------- */
  TABLOAD.rec = loadRecordings; TABLOAD.rep = loadReports;
  const origHol = TABLOAD.hol; TABLOAD.hol = async () => { await origHol(); await renderStrictSettings(); };
  on('manager:ready', async () => {
    renderAlertState(); loadMissed();
    try { const k = 'lastPrune', last = +localStorage.getItem(k) || 0; if (Date.now() - last > 12 * 3600e3) { localStorage.setItem(k, String(Date.now())); pruneOld(); } } catch (_) { /* ignore */ }
  });
})();
