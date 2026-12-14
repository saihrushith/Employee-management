/* Chat between the manager and each employee (one thread per employee). Plain text, stored in the `messages` table.
   The employee sees only their own thread; the manager sees all. Writes go through rpc_send_message / rpc_mark_read. */
(() => {
  const S = { open: false, who: null, msgs: {}, ch: null, gen: 0, started: false, perm: false };
  const mgr = () => me && me.role === 'manager';
  const tz = () => (CFG && CFG.tz) || 'Asia/Kolkata';
  const hm = (t) => new Date(t).toLocaleTimeString('en-IN', { timeZone: tz(), hour: '2-digit', minute: '2-digit', hour12: true });
  const day = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz() });
  const nice = (t) => { const d = day(t), today = day(Date.now()); return d === today ? 'Today' : d === day(Date.now() - 864e5) ? 'Yesterday' : new Date(t).toLocaleDateString('en-IN', { timeZone: tz(), day: '2-digit', month: 'short', year: 'numeric' }); };
  const nameOf = (id) => ((mgr() ? (M.emps || []).find((x) => x.id === id) : null) || {}).full_name || 'Employee';
  const unreadIn = (id) => (S.msgs[id] || []).filter((m) => !m.read_at && m.sender_id !== me.id).length;
  const total = () => (mgr() ? (M.emps || []).reduce((n, x) => n + unreadIn(x.id), 0) : unreadIn(me.id));

  function css() {
    const st = document.createElement('style');
    st.textContent = `
#chatBtn{position:fixed;right:16px;bottom:16px;z-index:60;border-radius:999px;padding:11px 18px;box-shadow:0 4px 18px #0006}
#chatBtn .cb{background:var(--bad);color:#fff;border-radius:999px;padding:1px 7px;font-size:12px;margin-left:6px}
#chatBtn.pulse{animation:chp 1s ease-in-out 4}@keyframes chp{50%{transform:scale(1.12)}}
#chatPanel{position:fixed;right:16px;bottom:70px;z-index:60;width:min(360px,calc(100vw - 32px));height:min(520px,calc(100vh - 100px));display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--line);border-radius:14px;box-shadow:0 10px 40px #0008;overflow:hidden}
#chatPanel.hidden{display:none}
#chatPanel .chh{display:flex;gap:8px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--line);background:var(--panel2)}
#chatPanel .chh b{flex:1}#chatPanel .chh select{width:auto;max-width:200px}
#chatList{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:4px;background:var(--bg)}
#chatList .dd{align-self:center;font-size:11px;color:var(--muted);background:var(--panel2);border-radius:999px;padding:2px 10px;margin:8px 0 4px}
#chatList .m{max-width:82%;padding:7px 10px;border-radius:12px;white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.35}
#chatList .m.me{align-self:flex-end;background:#1f6f4a;color:#fff;border-bottom-right-radius:3px}
#chatList .m.they{align-self:flex-start;background:var(--panel2);border-bottom-left-radius:3px}
#chatList .m small{display:block;text-align:right;font-size:10.5px;opacity:.7;margin-top:2px}
#chatList .m .rd{color:#6cc7ff;opacity:1}
#chatList .none{margin:auto;color:var(--muted);text-align:center;font-size:13px}
#chatForm{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line);align-items:flex-end}
#chatForm textarea{flex:1;resize:none;max-height:110px;margin:0}#chatErr{color:var(--bad);font-size:12px;padding:0 12px 6px}`;
    document.head.appendChild(st);
  }
  function dom() {
    const b = document.createElement('button'); b.id = 'chatBtn'; b.className = 'hidden'; b.innerHTML = '💬 Chat <span class="cb hidden"></span>'; document.body.appendChild(b);
    const p = document.createElement('div'); p.id = 'chatPanel'; p.className = 'hidden';
    p.innerHTML = '<div class="chh"><b id="chatTitle">Chat</b><select id="chatWho" class="hidden"></select><button class="ghost" id="chatX" title="Close">✕</button></div><div id="chatList"></div><div id="chatErr"></div><form id="chatForm"><textarea id="chatIn" rows="1" maxlength="2000" placeholder="Type a message"></textarea><button type="submit">Send</button></form>';
    document.body.appendChild(p);
    b.onclick = () => (S.open ? close() : open()); $('chatX').onclick = close;
    $('chatWho').onchange = () => { S.who = $('chatWho').value; render(); markRead(); };
    $('chatForm').onsubmit = (e) => { e.preventDefault(); send(); };
    const ta = $('chatIn'); ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } };
    ta.oninput = () => { ta.style.height = 'auto'; ta.style.height = Math.min(110, ta.scrollHeight) + 'px'; };
  }
  function renderBadge() {
    const n = total(), cb = document.querySelector('#chatBtn .cb'); if (!cb) return;
    cb.textContent = n; cb.classList.toggle('hidden', !n);
    if (window.strictChat) window.strictChat.badge(n);
  }
  function render() {
    if (!$('chatPanel')) return;
    const sel = $('chatWho');
    if (mgr()) {
      sel.classList.remove('hidden'); $('chatTitle').textContent = 'Chat with';
      sel.innerHTML = (M.emps || []).map((x) => { const n = unreadIn(x.id); return `<option value="${x.id}">${esc(x.full_name)}${n ? ' (' + n + ')' : ''}</option>`; }).join(''); sel.value = S.who || '';
    } else { sel.classList.add('hidden'); $('chatTitle').textContent = 'Chat with your manager'; }
    const list = $('chatList'), id = mgr() ? S.who : me.id, arr = (S.msgs[id] || []);
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 80 || !list.childElementCount;
    if (!arr.length) { list.innerHTML = `<div class="none">No messages yet.<br>${mgr() ? 'Say hello to ' + esc(nameOf(id)) + '.' : 'Write to your manager here.'}</div>`; renderBadge(); return; }
    let last = '';
    list.innerHTML = arr.map((m) => {
      const d = day(m.created_at), head = d !== last ? `<div class="dd">${esc(nice(m.created_at))}</div>` : ''; last = d; const mine = m.sender_id === me.id;
      return head + `<div class="m ${mine ? 'me' : 'they'}">${esc(m.body)}<small>${hm(m.created_at)}${mine ? ` <span class="${m.read_at ? 'rd' : ''}">${m.read_at ? '✓✓' : '✓'}</span>` : ''}</small></div>`;
    }).join('');
    if (stick) list.scrollTop = list.scrollHeight;
    renderBadge();
  }
  const visible = () => S.open && !document.hidden;
  async function markRead() {
    const id = mgr() ? S.who : me.id; if (!id || !visible() || !unreadIn(id)) return;
    const { error } = await sb.rpc('rpc_mark_read', { p_employee: mgr() ? id : null });
    if (!error) { const now = new Date().toISOString(); (S.msgs[id] || []).forEach((m) => { if (!m.read_at && m.sender_id !== me.id) m.read_at = now; }); render(); }
  }
  function open() {
    S.open = true; $('chatPanel').classList.remove('hidden'); $('chatBtn').classList.remove('pulse');
    if (mgr() && !S.who) S.who = pick();
    if (!S.perm) { S.perm = true; try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (_) { /* ignore */ } }
    render(); markRead(); setTimeout(() => $('chatIn').focus(), 50);
  }
  function close() { S.open = false; $('chatPanel').classList.add('hidden'); }
  const pick = () => { const e = (M.emps || []); const u = e.find((x) => unreadIn(x.id)); return (u || M.emp || e[0] || {}).id || null; };
  function put(m) {
    const a = S.msgs[m.employee_id] = S.msgs[m.employee_id] || []; const i = a.findIndex((x) => x.id === m.id);
    if (i >= 0) a[i] = Object.assign(a[i], m); else { a.push(m); a.sort((x, y) => x.id - y.id); }
  }
  async function send() {
    const ta = $('chatIn'), body = ta.value.trim(), to = mgr() ? S.who : me.id; if (!body || !to) return;
    $('chatErr').textContent = ''; ta.value = ''; ta.style.height = 'auto';
    const { data, error } = await sb.rpc('rpc_send_message', { p_employee: to, p_body: body });
    if (error) { $('chatErr').textContent = /slow down/.test(error.message) ? 'Too fast, wait a few seconds.' : 'Could not send: ' + error.message; ta.value = body; return; }
    put({ id: data, employee_id: to, sender_id: me.id, body, created_at: new Date().toISOString(), read_at: null }); render();
  }
  function incoming(m) {
    const fresh = !(S.msgs[m.employee_id] || []).some((x) => x.id === m.id); put(m);
    const theirs = m.sender_id !== me.id;
    if (fresh && theirs) {
      if (window.strictChat) window.strictChat.beep();
      const viewing = visible() && (!mgr() || S.who === m.employee_id);
      if (!viewing) {
        $('chatBtn').classList.add('pulse'); setTimeout(() => $('chatBtn').classList.remove('pulse'), 4200);
        try { if (window.Notification && Notification.permission === 'granted' && (document.hidden || !S.open)) { const n = new Notification('💬 ' + (mgr() ? nameOf(m.employee_id) : 'Manager'), { body: m.body.slice(0, 120), tag: 'chat-' + m.employee_id, renotify: true }); n.onclick = () => { try { window.focus(); } catch (_) { /* ignore */ } if (mgr()) S.who = m.employee_id; open(); n.close(); }; } } catch (_) { /* ignore */ }
        if (!mgr() && !document.hidden && !S.open) { open(); }   // employee: bring the message into view
      }
    }
    render(); markRead();
  }
  async function load() {
    let q = sb.from('messages').select('*').order('id', { ascending: false }).limit(mgr() ? 400 : 150);
    if (!mgr()) q = q.eq('employee_id', me.id);
    const { data, error } = await q; if (error || !data) return;
    data.slice().reverse().forEach(put); render(); markRead();
  }
  async function subscribe() {
    const gen = ++S.gen;
    if (S.ch) { const o = S.ch; S.ch = null; try { await Promise.race([sb.removeChannel(o), new Promise((r) => setTimeout(r, 3000))]); } catch (_) { /* ignore */ } }
    if (typeof rtAuth === 'function') await rtAuth();
    const ch = sb.channel('chat-' + me.id + '-' + gen); S.ch = ch;
    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (p) => incoming(p.new))
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, (p) => { put(p.new); render(); })
      .subscribe((st) => { if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(st) && S.gen === gen) setTimeout(() => { if (S.gen === gen) subscribe(); }, 4000); else if (st === 'SUBSCRIBED') load(); });
  }
  function start() {
    if (S.started) return; S.started = true; css(); dom(); $('chatBtn').classList.remove('hidden');
    if (mgr()) S.who = pick();
    load(); subscribe();
    setInterval(() => { if (!document.hidden) load(); }, 20000);   // safety net if a live update is missed
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); markRead(); } });
  }
  on('manager:ready', start); on('employee:ready', start);
})();
