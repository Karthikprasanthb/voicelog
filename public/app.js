(function () {
  'use strict';

  var STORE_KEY = 'voicelog.entries.v1';
  var REQUIRED = ['work_order', 'machine', 'quantity_done'];
  var KEYS = ['work_order', 'machine', 'quantity_done', 'quantity_rejected', 'reject_reason', 'downtime_minutes', 'downtime_reason'];
  var NAMES = { work_order: 'Work order', machine: 'Machine', quantity_done: 'Pieces done' };
  var JSON_H = { 'Content-Type': 'application/json' };
  var S = { entries: [], draft: null, tab: 'log', busy: false, rec: null, flags: { nokey: false, offline: false, norec: false } };
  var $ = function (id) { return document.getElementById(id); };

  /* ---------- storage and small UI helpers ---------- */
  function loadEntries() {
    try { var l = JSON.parse(window.localStorage.getItem(STORE_KEY) || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
  }
  function persist() {
    try { window.localStorage.setItem(STORE_KEY, JSON.stringify(S.entries)); } catch (e) { /* storage blocked */ }
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) { n.className = cls; }
    if (text !== undefined) { n.textContent = text; }
    return n;
  }
  function say(text, kind) {
    var s = S.tab === 'ask' ? $('ask-status') : $('status');
    s.textContent = text;
    s.className = 'status' + (kind ? ' ' + kind : '');
  }
  function setMic(on) {
    $('mic').classList.toggle('listening', on);
    $('mic').setAttribute('aria-label', on ? 'Stop listening' : 'Start listening');
  }
  function showTyped(on) { $('typed').hidden = !on; }
  function updateBanner() {
    var p = [];
    if (S.flags.norec) { p.push('Recording is not supported in this browser. Type your entries instead.'); }
    if (S.flags.offline) { p.push('Cannot reach the server or the AI service. Check the connection and try again.'); }
    if (S.flags.nokey) { p.push('Key not set: voice and AI features are off. You can still fill entries by hand and use the dashboard.'); }
    $('banner').hidden = !p.length;
    $('banner').textContent = p.join(' ');
  }

  function api(path, opts) {
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'http'); e.code = j.error || 'http'; throw e; }
        S.flags.offline = false; updateBanner();
        return j;
      });
    });
  }
  function aiError(e) {
    if (e.code === 'key_not_set') { S.flags.nokey = true; updateBanner(); say('Key not set: voice AI is off. Fill the entry by hand.', 'warn'); showTyped(true); return; }
    if (e.code === 'empty') { say('I did not hear any words. Move closer and try again.', 'warn'); return; }
    S.flags.offline = true; updateBanner(); say('The AI service did not respond. Try again or type.', 'warn');
  }

  /* ---------- recording (sent to the server for transcription) ---------- */
  function startRecording(purpose) {
    if (S.rec || S.busy) { return; }
    $('permission').hidden = true;
    if (!navigator.mediaDevices || !window.MediaRecorder) { S.flags.norec = true; updateBanner(); showTyped(true); return; }
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
      var mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].filter(function (m) { return MediaRecorder.isTypeSupported(m); })[0];
      var mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      var chunks = [];
      var r = { mr: mr, spoke: false, quiet: 0, t0: Date.now(), timer: null, ctx: null, cancel: false };
      mr.ondataavailable = function (e) { if (e.data && e.data.size) { chunks.push(e.data); } };
      mr.onstop = function () {
        clearInterval(r.timer);
        if (r.ctx) { try { r.ctx.close(); } catch (e) { /* ignore */ } }
        stream.getTracks().forEach(function (t) { t.stop(); });
        S.rec = null; setMic(false);
        if (r.cancel) { return; }
        if (!r.spoke) { say('I did not hear anything. Tap the mic and try again.', 'warn'); return; }
        send(new Blob(chunks, { type: mr.mimeType || 'audio/webm' }), purpose);
      };
      try {   // stop by itself after a pause in speech
        var AC = window.AudioContext || window.webkitAudioContext;
        r.ctx = new AC();
        var an = r.ctx.createAnalyser();
        an.fftSize = 1024;
        r.ctx.createMediaStreamSource(stream).connect(an);
        var buf = new Uint8Array(an.fftSize);
        r.timer = setInterval(function () {
          an.getByteTimeDomainData(buf);
          var peak = 0;
          for (var i = 0; i < buf.length; i++) { peak = Math.max(peak, Math.abs(buf[i] - 128)); }
          if (peak > 12) { r.spoke = true; r.quiet = 0; } else { r.quiet += 150; }
          var t = Date.now() - r.t0;
          if ((r.spoke && r.quiet > 1800) || (!r.spoke && t > 8000) || t > 30000) { stopRecording(); }
        }, 150);
      } catch (e) { r.spoke = true; }   // no analyser: tap the mic to stop
      S.rec = r;
      mr.start();
      setMic(true);
      say('Listening. Speak, then pause. Tap the mic to stop.');
    }).catch(function () {
      $('permission').hidden = false; showTyped(true);
      say('Microphone is blocked. Allow it in the browser, or type instead.', 'warn');
    });
  }
  function stopRecording() { if (S.rec && S.rec.mr.state !== 'inactive') { S.rec.mr.stop(); } }
  function cancelRecording() { if (S.rec) { S.rec.cancel = true; stopRecording(); } }

  function send(blob, purpose) {
    S.busy = true;
    say('Listening to the recording…');
    var fd = new FormData();
    fd.append('audio', blob, 'audio');
    fd.append('language', purpose === 'ask' || $('lang').value === 'auto' ? '' : $('lang').value);
    api('/api/transcribe', { method: 'POST', body: fd }).then(function (j) {
      var text = (j.text || '').trim();
      if (!text) { var e = new Error('empty'); e.code = 'empty'; throw e; }
      $(purpose === 'ask' ? 'ask-transcript' : 'transcript').textContent = text;
      return purpose === 'ask' ? runAsk(text) : handleText(text);
    }).catch(aiError).then(function () { S.busy = false; });
  }

  /* ---------- the entry ---------- */
  function missingFields(d) { return REQUIRED.filter(function (k) { return d[k] === null || d[k] === undefined || d[k] === ''; }); }
  function issueOf(d) {
    if (d.quantity_done !== null && (d.quantity_rejected || 0) > d.quantity_done) { return 'Rejected is more than done.'; }
    if ((d.downtime_minutes || 0) > 480) { return 'Downtime is over 8 hours.'; }
    return null;
  }
  function blankDraft() {
    var d = {};
    KEYS.forEach(function (k) { d[k] = null; });
    d.quantity_rejected = 0; d.downtime_minutes = 0;
    return d;
  }
  function anyField(f) { return KEYS.some(function (k) { return f[k] !== null && f[k] !== undefined; }); }

  function reviewMessage() {
    var miss = missingFields(S.draft);
    if (miss.length) { say('Still needed: ' + miss.map(function (k) { return NAMES[k]; }).join(', ') + '. Tap the mic and say them.', 'warn'); }
    else { say('Check the entry. Say “save” or tap Save.'); }
  }

  function handleText(text) {
    say('Understanding…');
    var expect = S.draft ? missingFields(S.draft) : [];
    return api('/api/parse', { method: 'POST', headers: JSON_H, body: JSON.stringify({ transcript: text, expect: expect }) }).then(function (j) {
      var f = j.fields || {};
      if (j.intent === 'discard' && S.draft) { discardDraft(); return; }
      if (!anyField(f) && !(j.intent === 'save' && S.draft)) {
        say('I could not find any details. Say work order, machine, pieces done, rejects and downtime.', 'warn');
        return;
      }
      if (!S.draft) { S.draft = blankDraft(); }
      KEYS.forEach(function (k) { if (f[k] !== null && f[k] !== undefined) { S.draft[k] = f[k]; } });
      renderDraft();
      if (j.intent === 'save') { saveDraft(); } else { reviewMessage(); }
    });
  }

  function saveDraft() {
    var d = S.draft;
    if (!d) { return; }
    renderDraft();
    if (missingFields(d).length) { reviewMessage(); return; }
    var bad = issueOf(d);
    if (bad) { say(bad + ' Please correct it.', 'warn'); return; }
    S.entries.unshift({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ts: Date.now(), operator: $('operator').value,
      work_order: d.work_order, machine: d.machine, quantity_done: d.quantity_done,
      quantity_rejected: d.quantity_rejected || 0, reject_reason: d.reject_reason,
      downtime_minutes: d.downtime_minutes || 0, downtime_reason: d.downtime_reason
    });
    persist();
    $('draft').classList.add('saved');
    say('Saved.', 'ok');
    renderDash();
    setTimeout(function () { $('draft').classList.remove('saved'); S.draft = null; renderDraft(); }, 1200);
  }

  function discardDraft() {
    S.draft = null; renderDraft();
    $('transcript').textContent = '';
    say('Discarded. Tap the mic to start again.');
  }

  /* ---------- draft card ---------- */
  var FIELD_DEFS = [
    { key: 'work_order', label: 'Work order', type: 'text', required: true },
    { key: 'machine', label: 'Machine', type: 'number', required: true },
    { key: 'quantity_done', label: 'Pieces done', type: 'number', required: true },
    { key: 'quantity_rejected', label: 'Rejected', type: 'number' },
    { key: 'reject_reason', label: 'Reject reason', type: 'text', wide: true },
    { key: 'downtime_minutes', label: 'Downtime (min)', type: 'number' },
    { key: 'downtime_reason', label: 'Downtime reason', type: 'text', wide: true }
  ];

  function renderDraft() {
    var card = $('draft');
    var box = $('draft-fields');
    box.textContent = '';
    if (!S.draft) { card.hidden = true; return; }
    card.hidden = false;
    FIELD_DEFS.forEach(function (f) {
      var wrap = el('label', 'field' + (f.wide ? ' wide' : ''));
      var missing = f.required && (S.draft[f.key] === null || S.draft[f.key] === '');
      if (missing) { wrap.classList.add('missing'); }
      wrap.appendChild(el('span', '', f.label + (missing ? ' (needed)' : '')));
      var input = document.createElement('input');
      input.type = f.type === 'number' ? 'number' : 'text';
      if (f.type === 'number') { input.inputMode = 'numeric'; input.min = '0'; }
      var v = S.draft[f.key];
      input.value = v === null || v === undefined ? '' : v;
      input.addEventListener('input', function () {
        var val = input.value.trim();
        if (f.type === 'number') { S.draft[f.key] = val === '' ? null : parseInt(val, 10); }
        else { S.draft[f.key] = val === '' ? null : val; }
        wrap.classList.toggle('missing', Boolean(f.required) && S.draft[f.key] === null);
      });
      wrap.appendChild(input);
      box.appendChild(wrap);
    });
  }

  /* ---------- dashboard ---------- */
  function startOfToday() { var d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function todayEntries() { var t0 = startOfToday(); return S.entries.filter(function (e) { return e.ts >= t0; }); }

  function renderBars(id, rows, unit) {
    var box = $(id);
    box.textContent = '';
    if (!rows.length) { box.appendChild(el('p', 'empty', 'Nothing logged yet today.')); return; }
    var max = Math.max.apply(null, rows.map(function (r) { return r.value; })) || 1;
    rows.forEach(function (r) {
      var row = el('div', 'bar-row');
      row.appendChild(el('span', '', r.label));
      var track = el('div', 'bar-track');
      var fill = el('div', 'bar-fill');
      fill.style.width = Math.max(4, (r.value / max) * 100) + '%';
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(el('span', '', r.value + (unit || '')));
      box.appendChild(row);
    });
  }

  function groupSum(list, keyFn, valFn) {
    var sums = {};
    list.forEach(function (e) {
      var k = keyFn(e);
      if (k) { sums[k] = (sums[k] || 0) + valFn(e); }
    });
    return Object.keys(sums).map(function (k) { return { label: k, value: sums[k] }; })
      .filter(function (r) { return r.value > 0; })
      .sort(function (a, b) { return b.value - a.value; });
  }

  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function hhmm(ts) {
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function entryLine(e) {
    var li = el('li');
    var top = el('div', 'e-top');
    top.appendChild(el('strong', '', 'WO ' + e.work_order));
    top.appendChild(el('span', 'chip', 'Machine ' + e.machine));
    top.appendChild(el('span', 'chip', e.quantity_done + ' done'));
    if (e.quantity_rejected) { top.appendChild(el('span', 'chip bad', e.quantity_rejected + ' rejected')); }
    if (e.downtime_minutes) { top.appendChild(el('span', 'chip warn', e.downtime_minutes + ' min down')); }
    li.appendChild(top);
    var extra = [];
    if (e.reject_reason) { extra.push('Reject: ' + e.reject_reason); }
    if (e.downtime_reason) { extra.push('Downtime: ' + e.downtime_reason); }
    li.appendChild(el('div', 'meta', hhmm(e.ts) + ' · ' + e.operator + (extra.length ? ' · ' + extra.join(' · ') : '')));
    return li;
  }

  function renderDash() {
    var today = todayEntries();
    var done = 0, rej = 0, down = 0, wos = {};
    today.forEach(function (e) {
      done += e.quantity_done || 0; rej += e.quantity_rejected || 0; down += e.downtime_minutes || 0;
      wos[e.work_order] = true;
    });
    $('kpi-done').textContent = done;
    $('kpi-rate').textContent = (done ? Math.round((rej * 1000) / done) / 10 : 0) + '%';
    $('kpi-down').textContent = down;
    $('kpi-wo').textContent = Object.keys(wos).length;
    renderBars('chart-reasons', groupSum(today,
      function (e) { return e.reject_reason ? cap(e.reject_reason) : (e.quantity_rejected ? 'Not stated' : null); },
      function (e) { return e.quantity_rejected || 0; }), '');
    renderBars('chart-machines', groupSum(today,
      function (e) { return e.machine ? 'Machine ' + e.machine : null; },
      function (e) { return e.downtime_minutes || 0; }), ' min');
    var feed = $('feed');
    feed.textContent = '';
    if (!S.entries.length) { feed.appendChild(el('li', 'empty', 'No entries yet. Log one by voice or load demo data.')); }
    S.entries.slice().sort(function (a, b) { return b.ts - a.ts; }).slice(0, 50)
      .forEach(function (e) { feed.appendChild(entryLine(e)); });
  }

  function loadDemo() {
    var t0 = startOfToday();
    var now = Date.now();
    var day = 86400000;
    // [work order, machine, done, rejected, reject reason, downtime, downtime reason, operator]
    var today = [
      ['4521', 3, 120, 6, 'surface damage', 15, 'tool change', 'Ravi'],
      ['4521', 3, 110, 9, 'surface damage', 0, null, 'Ravi'],
      ['4522', 1, 150, 3, 'burr', 0, null, 'Selvi'],
      ['4522', 1, 140, 4, 'burr', 10, 'material shortage', 'Selvi'],
      ['3310', 2, 80, 2, 'wrong dimension', 0, null, 'Imran'],
      ['3311', 4, 95, 1, 'burr', 25, 'power cut', 'Imran'],
      ['4523', 3, 100, 8, 'surface damage', 20, 'tool change', 'Ravi'],
      ['4524', 2, 130, 3, 'wrong dimension', 0, null, 'Imran'],
      ['4525', 1, 160, 2, 'burr', 0, null, 'Selvi']
    ];
    var yest = [
      ['4518', 3, 125, 2, 'burr', 10, 'machine setup', 'Ravi'],
      ['4519', 1, 150, 3, 'burr', 0, null, 'Selvi'],
      ['3308', 2, 90, 1, 'wrong dimension', 0, null, 'Imran'],
      ['3309', 4, 100, 2, 'burr', 15, 'power cut', 'Imran'],
      ['4520', 3, 115, 3, 'surface damage', 0, null, 'Ravi'],
      ['4517', 1, 145, 2, 'burr', 5, 'tool change', 'Selvi']
    ];
    function make(rows, base, step, cap) {
      return rows.map(function (r, i) {
        var ts = Math.min(base + (i + 1) * step * 60000, cap);
        return {
          id: 'demo' + base + i, ts: ts, work_order: r[0], machine: r[1], quantity_done: r[2],
          quantity_rejected: r[3], reject_reason: r[4], downtime_minutes: r[5], downtime_reason: r[6], operator: r[7]
        };
      });
    }
    var demo = make(today, t0 + 6 * 3600000, 40, now - 60000)
      .concat(make(yest, t0 - day + 8 * 3600000, 60, t0 - 60000));
    S.entries = S.entries.filter(function (e) { return String(e.id).indexOf('demo') !== 0; }).concat(demo);
    persist();
    renderDash();
  }

  function exportCsv() {
    var head = ['time', 'operator', 'work_order', 'machine', 'quantity_done', 'quantity_rejected',
      'reject_reason', 'downtime_minutes', 'downtime_reason'];
    function q(v) { return '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"'; }
    var lines = [head.join(',')];
    S.entries.slice().sort(function (a, b) { return a.ts - b.ts; }).forEach(function (e) {
      lines.push([new Date(e.ts).toISOString(), e.operator, e.work_order, e.machine, e.quantity_done,
        e.quantity_rejected, e.reject_reason, e.downtime_minutes, e.downtime_reason].map(q).join(','));
    });
    var blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'voicelog-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  /* ---------- ask tab ---------- */
  function runAsk(question) {
    say('Thinking…');
    var recent = S.entries.slice().sort(function (a, b) { return b.ts - a.ts; }).slice(0, 200);
    return api('/api/ask', { method: 'POST', headers: JSON_H, body: JSON.stringify({ question: question, entries: recent }) }).then(function (out) {
      $('ask-card').hidden = false;
      $('ask-answer').textContent = out.answer || 'I could not find an answer in the logged entries.';
      $('ask-mode').className = 'pill';
      $('ask-mode').textContent = 'AI answer';
      var list = $('ask-used');
      list.textContent = '';
      var used = S.entries.filter(function (e) { return (out.used || []).indexOf(e.id) !== -1; });
      if (!used.length) { list.appendChild(el('li', 'empty', 'No specific entries referenced.')); }
      used.slice(0, 8).forEach(function (e) { list.appendChild(entryLine(e)); });
      say('Tap the mic to ask another question.');
    });
  }

  /* ---------- wiring ---------- */
  function switchTab(name) {
    cancelRecording();
    S.tab = name;
    ['log', 'dash', 'ask'].forEach(function (t) { $('tab-' + t).hidden = t !== name; });
    document.querySelectorAll('.tab').forEach(function (b) {
      var on = b.getAttribute('data-tab') === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('micbar').hidden = name === 'dash';
    if (name === 'dash') { renderDash(); }
  }

  function runTyped(text, after) {
    if (!text || S.busy) { return; }
    S.busy = true;
    after();
    (S.tab === 'ask' ? runAsk(text) : handleText(text)).catch(aiError).then(function () { S.busy = false; });
  }

  function init() {
    S.entries = loadEntries();
    document.querySelectorAll('.tab').forEach(function (b) {
      b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); });
    });
    $('mic').addEventListener('click', function () {
      if (S.busy) { return; }
      if (S.rec) { stopRecording(); return; }
      startRecording(S.tab === 'ask' ? 'ask' : 'entry');
    });
    $('draft-save').addEventListener('click', saveDraft);
    $('draft-discard').addEventListener('click', discardDraft);
    $('typed-toggle').addEventListener('click', function () { showTyped($('typed').hidden); });
    $('manual').addEventListener('click', function () { S.draft = blankDraft(); renderDraft(); reviewMessage(); });
    $('typed-go').addEventListener('click', function () {
      var text = $('typed-text').value.trim();
      runTyped(text, function () { $('typed-text').value = ''; $('transcript').textContent = text; });
    });
    $('typed-text').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('typed-go').click(); }
    });
    $('ask-go').addEventListener('click', function () {
      var q = $('ask-text').value.trim();
      runTyped(q, function () { $('ask-transcript').textContent = q; });
    });
    $('ask-text').addEventListener('keydown', function (e) { if (e.key === 'Enter') { $('ask-go').click(); } });
    $('demo').addEventListener('click', loadDemo);
    $('export').addEventListener('click', exportCsv);
    $('clear').addEventListener('click', function () {
      if (window.confirm('Delete all saved entries on this device?')) { S.entries = []; persist(); renderDash(); }
    });
    fetch('/api/health').then(function (r) { return r.json(); }).then(function (j) {
      S.flags.nokey = !j.llm; updateBanner();
    }).catch(function () { S.flags.offline = true; updateBanner(); });
    document.addEventListener('keydown', function (e) {   // PC: M starts or stops the mic
      var t = e.target.tagName;
      if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey && !/INPUT|TEXTAREA|SELECT/.test(t) && !$('micbar').hidden) { $('mic').click(); }
    });
    var deferred = null;
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; $('install').hidden = false; });
    $('install').addEventListener('click', function () { if (deferred) { deferred.prompt(); deferred = null; $('install').hidden = true; } });
    if ('serviceWorker' in navigator) { navigator.serviceWorker.register('sw.js').catch(function () { /* needs https or localhost */ }); }
    renderDash();
  }

  init();
})();
