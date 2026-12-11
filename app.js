'use strict';
/*
 * ZOE 운행 기록 PWA
 * ESP32(zoe_ble.ino)와 Web Bluetooth로 연결해 이벤트를 받아 IndexedDB에 저장하고,
 * Apps Script 웹앱으로 보내 구글 시트에 기록한다.
 */

const SVC = '7a0e0001-5f0b-4c8e-9a1d-20e5d0e0a001';
const EVT_UUID = '7a0e0002-5f0b-4c8e-9a1d-20e5d0e0a001';
const CMD_UUID = '7a0e0003-5f0b-4c8e-9a1d-20e5d0e0a001';

const KEYS = ['vs', 'lk', 'pg', 'ch', 'odo', 'rng', 'v12', 'soc', 'soh'];
const META = {
  vs: { label: '차량 상태', state: true },
  lk: { label: '잠금', state: true },
  pg: { label: '플러그', state: true },
  ch: { label: '충전', state: true },
  odo: { label: 'ODO', unit: 'km', dec: 0 },
  rng: { label: '주행가능거리', unit: 'km', dec: 0 },
  v12: { label: '12V', unit: 'V', dec: 2 },
  soc: { label: 'SoC', unit: '%', dec: 2 },
  soh: { label: 'SOH', unit: '%', dec: 2 },
};
const VS = { 0: 'sleep', 1: 'wake-up', 2: 'cut-off 대기', 3: 'ACC', 5: 'IGN', 6: '시동 중', 7: '주행 가능', 9: '시스템 정지' };
const CH = { 0: '없음', 1: '예약 대기', 2: '종료', 3: '충전 중', 4: '실패', 5: '전류 대기', 6: '충전구 열림' };

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ 설정
const cfg = Object.assign(
  { url: '', token: '', auto: true, gps: false, wake: false },
  safeJson(localStorage.getItem('zoe.cfg')) || {}
);
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
function saveCfg() { try { localStorage.setItem('zoe.cfg', JSON.stringify(cfg)); } catch {} }

// ------------------------------------------------------------------ 표시용 문장
function valueText(key, v) {
  if (v === null || v === undefined) return '—';
  const m = META[key];
  if (key === 'vs') return `${v} ${VS[v] ?? '기타'}`;
  if (key === 'lk') return v ? '잠김' : '풀림';
  if (key === 'pg') return v ? '연결' : '분리';
  if (key === 'ch') return `${v} ${CH[v] ?? '기타'}`;
  return `${v.toFixed(m.dec)} ${m.unit}`;
}

// init: 이 항목의 첫 값이거나 응답 없음에서 돌아온 값 (변화가 아님)
function eventText(key, v, init) {
  const m = META[key];
  if (v === null) return `${m.label} 응답 없음`;
  if (init) return `${m.label}: ${valueText(key, v)}`;
  if (key === 'vs') return `차량 상태 → ${valueText(key, v)}`;
  if (key === 'lk') return v ? '잠금 (lock)' : '잠금 해제 (unlock)';
  if (key === 'pg') return v ? '플러그 연결' : '플러그 분리';
  if (key === 'ch') return v === 3 ? '충전 시작' : v === 2 ? '충전 종료' : `충전 상태 → ${valueText(key, v)}`;
  return `${m.label} ${valueText(key, v)}`;
}

const fmtTime = (ts) => {
  const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

// ------------------------------------------------------------------ IndexedDB
const idb = (() => {
  let dbp;
  const open = () => (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('zoelog', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      const s = d.createObjectStore('events', { keyPath: 'id' });
      s.createIndex('sent', 'sent');
      s.createIndex('ts', 'ts');
      d.createObjectStore('meta', { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function tx(store, mode, fn) {
    const d = await open();
    const t = d.transaction(store, mode);
    const out = await fn(t.objectStore(store));
    await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
    return out;
  }
  return { tx, req };
})();

const db = {
  async add(rec) {
    try { await idb.tx('events', 'readwrite', (s) => idb.req(s.add(rec))); return true; }
    catch (e) { if (e && e.name === 'ConstraintError') return false; throw e; }
  },
  async patch(id, patch) {
    await idb.tx('events', 'readwrite', async (s) => {
      const r = await idb.req(s.get(id));
      if (r) await idb.req(s.put(Object.assign(r, patch)));
    });
  },
  unsent: (limit) => idb.tx('events', 'readonly', (s) => idb.req(s.index('sent').getAll(IDBKeyRange.only(0), limit))),
  async markSent(ids) {
    await idb.tx('events', 'readwrite', async (s) => {
      for (const id of ids) {
        const r = await idb.req(s.get(id));
        if (r) { r.sent = 1; await idb.req(s.put(r)); }
      }
    });
  },
  all: () => idb.tx('events', 'readonly', (s) => idb.req(s.getAll())),
  async recent(n) {
    return idb.tx('events', 'readonly', (s) => new Promise((res, rej) => {
      const out = [];
      const c = s.index('ts').openCursor(null, 'prev');
      c.onsuccess = () => {
        const cur = c.result;
        if (cur && out.length < n) { out.push(cur.value); cur.continue(); } else res(out);
      };
      c.onerror = () => rej(c.error);
    }));
  },
  countAll: () => idb.tx('events', 'readonly', (s) => idb.req(s.count())),
  countUnsent: () => idb.tx('events', 'readonly', (s) => idb.req(s.index('sent').count(IDBKeyRange.only(0)))),
  async purgeSent() {
    await idb.tx('events', 'readwrite', (s) => new Promise((res, rej) => {
      const c = s.index('sent').openCursor(IDBKeyRange.only(1));
      c.onsuccess = () => { const cur = c.result; if (cur) { cur.delete(); cur.continue(); } else res(); };
      c.onerror = () => rej(c.error);
    }));
  },
  getMeta: (k) => idb.tx('meta', 'readonly', (s) => idb.req(s.get(k))),
  putMeta: (v) => idb.tx('meta', 'readwrite', (s) => idb.req(s.put(v))),
};

// ------------------------------------------------------------------ 상태
const S = {
  dev: null, evtC: null, cmdC: null,
  conn: false, want: false, retrying: false,
  buf: '', dec: new TextDecoder(), chain: Promise.resolve(), waiters: [],
  bootId: null, offset: null,         // 현재 연결의 부팅 ID, (epoch - uptime) 보정값
  lastBoot: null, lastSeq: 0,         // 마지막으로 연속 수신한 위치 (저장됨)
  pending: new Set(), prev: {},       // 연속 수신 앞쪽 seq들, 항목별 직전 값
  values: {}, polling: true,
  resyncTimer: null, lastResync: 0, uploadTimer: null, uploading: false,
  wakeLock: null, lastRx: 0,
};

function setMsg(t, err) { const m = $('msg'); m.textContent = t || ''; m.className = err ? 'err' : ''; }

function setChip() {
  const c = $('chip');
  if (S.conn) { c.textContent = `연결됨 ${S.bootId ? '· ' + S.bootId : ''}`; c.className = 'chip on'; }
  else if (S.want) { c.textContent = S.retrying ? '재연결 중…' : '연결 대기'; c.className = 'chip wait'; }
  else { c.textContent = '연결 안 됨'; c.className = 'chip'; }
  $('btnConnect').disabled = S.conn || S.retrying;
  $('btnDisconnect').disabled = !S.want && !S.conn;
  $('btnSnap').disabled = !S.conn;
  $('btnPoll').disabled = !S.conn;
  $('btnPoll').textContent = S.polling ? 'CAN 요청 멈춤' : 'CAN 요청 재개';
}

// ------------------------------------------------------------------ 값 카드
function buildGrid() {
  $('grid').innerHTML = KEYS.map((k) =>
    `<div class="card"><div class="k">${META[k].label}</div><div class="v" id="v-${k}">—</div><div class="t" id="t-${k}"></div></div>`
  ).join('');
}
function showValue(key, v, ts) {
  const cur = S.values[key];
  if (cur && cur.ts > ts) return;
  S.values[key] = { v, ts };
  $('v-' + key).textContent = valueText(key, v);
  $('t-' + key).textContent = ts ? fmtTime(ts).slice(6) : '';
}

async function refreshStats() {
  const [n, u] = await Promise.all([db.countAll(), db.countUnsent()]);
  const last = S.lastRx ? fmtTime(S.lastRx).slice(6) : '—';
  $('stats').innerHTML = `보관 <b>${n}</b>건 · 미전송 <b>${u}</b>건 · 마지막 수신 <b>${last}</b> · 위치 ${cfg.gps ? '기록' : '끔'}`;
}

async function renderLog() {
  const rows = await db.recent(60);
  $('log').innerHTML = rows.length ? rows.map((r) =>
    `<li class="${r.init ? 'init' : ''}"><time>${fmtTime(r.ts)}</time><span class="tx">${esc(r.text)}</span><span class="ck">${r.sent ? '✓' : ''}</span></li>`
  ).join('') : '<li><span class="tx" style="color:var(--muted)">아직 기록이 없습니다</span></li>';
  refreshStats();
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let renderTimer;
const renderSoon = () => { clearTimeout(renderTimer); renderTimer = setTimeout(renderLog, 250); };

// ------------------------------------------------------------------ 메타(이어받기 위치) 저장
async function loadMeta() {
  const m = await db.getMeta('sync');
  if (m) { S.lastBoot = m.bootId; S.lastSeq = m.lastSeq; S.prev = m.prev || {}; }
}
let metaTimer;
function saveMetaSoon() {
  clearTimeout(metaTimer);
  metaTimer = setTimeout(() => db.putMeta({ k: 'sync', bootId: S.lastBoot, lastSeq: S.lastSeq, prev: S.prev }).catch(() => {}), 150);
}

// ------------------------------------------------------------------ BLE
async function send(s) {
  const b = new TextEncoder().encode(s);
  if (S.cmdC.writeValueWithResponse) await S.cmdC.writeValueWithResponse(b);
  else await S.cmdC.writeValue(b);
}

function waitLine(prefix, ms) {
  return new Promise((res, rej) => {
    const w = { prefix, res };
    S.waiters.push(w);
    setTimeout(() => {
      const i = S.waiters.indexOf(w);
      if (i >= 0) { S.waiters.splice(i, 1); rej(new Error('timeout ' + prefix)); }
    }, ms);
  });
}

function onNotify(e) {
  S.buf += S.dec.decode(e.target.value, { stream: true });
  let i;
  while ((i = S.buf.indexOf('\n')) >= 0) {
    const l = S.buf.slice(0, i).trim();
    S.buf = S.buf.slice(i + 1);
    if (l) S.chain = S.chain.then(() => handleLine(l)).catch((err) => console.error('line', l, err));
  }
}

async function handleLine(line) {
  S.lastRx = Date.now();
  const p = line.split(',');
  const wi = S.waiters.findIndex((w) => w.prefix === p[0]);
  if (wi >= 0) S.waiters.splice(wi, 1)[0].res(p);

  switch (p[0]) {
    case 'H': {
      S.bootId = p[1];
      if (S.offset == null) S.offset = Date.now() - Number(p[2]);
      if (S.lastBoot !== S.bootId) { S.lastBoot = S.bootId; S.lastSeq = 0; S.pending.clear(); S.prev = {}; saveMetaSoon(); }
      setChip();
      break;
    }
    case 'E': await onEvent(Number(p[1]), Number(p[2]), p[3], p[4] ?? ''); break;
    case 'L': {
      const oldest = Number(p[1]);
      if (S.lastSeq < oldest - 1) {
        setMsg(`보드의 보관 용량을 넘어 ${oldest - 1 - S.lastSeq}건이 사라졌습니다.`, true);
        S.lastSeq = oldest - 1;
        saveMetaSoon();
      }
      break;
    }
    case 'Y': setMsg('동기화 완료'); renderSoon(); scheduleUpload(300); break;
    case 'S': {
      const now = Date.now();
      KEYS.forEach((k, i) => {
        const raw = p[2 + i];
        showValue(k, raw === '' || raw === undefined ? null : Number(raw), now);
      });
      break;
    }
    case 'P': S.polling = p[1] === '1'; setChip(); break;
    case 'X': setMsg('보드 응답 오류: ' + (p[1] || ''), true); break;
  }
}

async function onEvent(seq, up, key, raw) {
  if (!META[key] || !S.bootId || !Number.isFinite(seq)) return;
  if (seq <= S.lastSeq) return;                         // 이미 받은 것
  const val = raw === '' ? null : Number(raw);
  const ts = Math.round(S.offset + up);
  const had = S.prev[key];
  const init = val !== null && (had === undefined || had === null);

  const rec = {
    id: `${S.bootId}-${seq}`, bootId: S.bootId, seq, ts, key, val,
    init, state: !!META[key].state, text: eventText(key, val, init),
    lat: null, lon: null, acc: null, sent: 0,
  };
  const added = await db.add(rec);
  if (added) {
    S.prev[key] = val;
    showValue(key, val, ts);
    if (cfg.gps && Math.abs(Date.now() - ts) < 15000) {
      getPos().then((pos) => pos && db.patch(rec.id, pos).then(renderSoon)).catch(() => {});
    }
    renderSoon();
    scheduleUpload(cfg.gps ? 8000 : 2500);
  }

  // 연속 수신 위치 갱신. 중간이 비면 보드에 다시 요청
  if (seq === S.lastSeq + 1) {
    S.lastSeq = seq;
    while (S.pending.has(S.lastSeq + 1)) { S.pending.delete(S.lastSeq + 1); S.lastSeq++; }
  } else {
    S.pending.add(seq);
    scheduleResync();
  }
  saveMetaSoon();
}

function scheduleResync() {
  clearTimeout(S.resyncTimer);
  S.resyncTimer = setTimeout(async () => {
    if (!S.conn || Date.now() - S.lastResync < 2000) return;
    S.lastResync = Date.now();
    setMsg(`누락 구간을 다시 요청합니다 (seq ${S.lastSeq + 1}~)`);
    try { await send(`sync,${S.lastBoot},${S.lastSeq}`); } catch (e) { console.error(e); }
  }, 600);
}

async function handshake() {
  S.offset = null;
  S.pending.clear();
  S.buf = '';
  const t0 = Date.now();
  try {
    const waiting = waitLine('T', 3000);
    await send('time,' + t0);
    const p = await waiting;
    S.offset = (t0 + Date.now()) / 2 - Number(p[1]);      // 왕복 시간의 중간을 보드가 받은 시각으로 봄
  } catch (e) { console.warn('time sync 실패, H 줄로 대체', e); }
  await send(`sync,${S.lastBoot || 0},${S.lastSeq || 0}`);
  setMsg('기록을 받는 중…');
}

async function connect() {
  setMsg('연결 중…');
  S.retrying = true; setChip();
  try {
    const srv = await S.dev.gatt.connect();
    const svc = await srv.getPrimaryService(SVC);
    S.evtC = await svc.getCharacteristic(EVT_UUID);
    S.cmdC = await svc.getCharacteristic(CMD_UUID);
    S.evtC.addEventListener('characteristicvaluechanged', onNotify);
    await S.evtC.startNotifications();
    S.conn = true; S.retrying = false;
    setChip();
    await handshake();
  } catch (e) {
    S.retrying = false; S.conn = false;
    try { S.dev.gatt.disconnect(); } catch {}
    setChip();
    throw e;
  }
}

function onDisc() {
  S.conn = false; S.bootId = null;
  setChip();
  if (S.want) { setMsg('연결이 끊겼습니다. 다시 연결하는 중…'); retryLoop(); }
}

async function retryLoop() {
  if (S.retrying || S.conn) return;
  let wait = 1500;
  while (S.want && !S.conn) {
    try { await connect(); return; }
    catch (e) {
      setMsg('재연결 실패: ' + (e.message || e) + ' — 잠시 후 다시 시도', true);
      setChip();
      await sleep(wait);
      wait = Math.min(wait * 1.6, 15000);
    }
  }
}

function useDevice(d) {
  if (S.dev && S.dev !== d) S.dev.removeEventListener('gattserverdisconnected', onDisc);
  S.dev = d;
  d.addEventListener('gattserverdisconnected', onDisc);
}

async function onConnectClick() {
  try {
    const d = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });
    useDevice(d);
    S.want = true;
    try { localStorage.setItem('zoe.dev', d.id); } catch {}
    await connect();
  } catch (e) {
    if (e && e.name === 'NotFoundError') { setMsg('선택을 취소했습니다.'); return; }
    setMsg('연결 실패: ' + (e.message || e), true);
    if (S.dev && S.want) retryLoop();
  }
  setChip();
}

function onDisconnectClick() {
  S.want = false;
  try { S.dev && S.dev.gatt.disconnect(); } catch {}
  S.conn = false; S.bootId = null;
  setMsg('연결을 끊었습니다.');
  setChip();
}

// 이전에 허용한 장치를 광고가 보이면 자동 연결 (Chrome 실험 기능이 켜져 있을 때만)
async function tryAutoDevice() {
  if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return;
  try {
    const id = localStorage.getItem('zoe.dev');
    const list = await navigator.bluetooth.getDevices();
    const d = list.find((x) => x.id === id) || list[0];
    if (!d || !d.watchAdvertisements) return;
    useDevice(d);
    S.want = true;
    setMsg('저장된 장치의 신호를 기다리는 중…');
    setChip();
    d.addEventListener('advertisementreceived', async function once() {
      d.removeEventListener('advertisementreceived', once);
      if (!S.conn) retryLoop();
    });
    await d.watchAdvertisements();
  } catch (e) { console.info('자동 연결 사용 불가', e); S.want = false; setChip(); }
}

// ------------------------------------------------------------------ 위치
function getPos() {
  return new Promise((res) => {
    if (!cfg.gps || !navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      (p) => res({ lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy) }),
      () => res(null),
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 15000 }
    );
  });
}

// ------------------------------------------------------------------ 화면 켜 두기
async function applyWake() {
  try {
    if (cfg.wake && S.conn && !S.wakeLock && navigator.wakeLock) {
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
    } else if ((!cfg.wake || !S.conn) && S.wakeLock) {
      await S.wakeLock.release(); S.wakeLock = null;
    }
  } catch {}
}
setInterval(applyWake, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) applyWake(); });

// ------------------------------------------------------------------ 업로드 (Apps Script)
function scheduleUpload(ms) {
  if (!cfg.auto || !cfg.url) return;
  clearTimeout(S.uploadTimer);
  S.uploadTimer = setTimeout(() => upload(false), ms);
}

async function upload(manual) {
  if (S.uploading) return;
  if (!cfg.url || !cfg.token) { if (manual) setMsg('설정에서 Apps Script URL과 토큰을 입력하세요.', true); return; }
  if (!navigator.onLine) { if (manual) setMsg('오프라인입니다. 연결되면 다시 시도합니다.', true); return; }
  S.uploading = true;
  let total = 0;
  try {
    for (;;) {
      const rows = (await db.unsent(100)).sort((a, b) => a.ts - b.ts);
      if (!rows.length) break;
      const payload = rows.map((r) => ({
        id: r.id, ts: r.ts, kind: r.init ? '초기값' : r.state ? '상태' : '수치',
        text: r.text, key: r.key, val: r.val, lat: r.lat, lon: r.lon, acc: r.acc, boot: r.bootId, seq: r.seq,
      }));
      const resp = await fetch(cfg.url, {
        method: 'POST', redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },     // preflight를 피함
        body: JSON.stringify({ token: cfg.token, rows: payload }),
      });
      const j = await resp.json();
      if (!j.ok) throw new Error(j.error || '서버 거절');
      await db.markSent(rows.map((r) => r.id));
      total += rows.length;
    }
    if (total || manual) setMsg(total ? `${total}건을 시트에 기록했습니다.` : '보낼 기록이 없습니다.');
  } catch (e) {
    setMsg('업로드 실패: ' + (e.message || e) + ' (나중에 다시 시도)', true);
  } finally {
    S.uploading = false;
    renderSoon();
  }
}
window.addEventListener('online', () => scheduleUpload(1000));

// ------------------------------------------------------------------ CSV
async function exportCsv() {
  const rows = (await db.all()).sort((a, b) => a.ts - b.ts);
  const q = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['시각', '구분', '내용', '항목', '값', '위도', '경도', '정확도(m)', '부팅ID', 'seq', '전송'];
  const lines = [head.join(',')].concat(rows.map((r) => [
    fmtTime(r.ts), r.init ? '초기값' : r.state ? '상태' : '수치', r.text, r.key, r.val, r.lat, r.lon, r.acc, r.bootId, r.seq, r.sent ? 'Y' : 'N',
  ].map(q).join(',')));
  const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `zoe-log-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ------------------------------------------------------------------ 시작
function loadSettingsUi() {
  $('url').value = cfg.url; $('token').value = cfg.token;
  $('auto').checked = cfg.auto; $('gps').checked = cfg.gps; $('wake').checked = cfg.wake;
}

async function main() {
  buildGrid();
  loadSettingsUi();
  setChip();
  if (!navigator.bluetooth) $('unsupported').style.display = 'block';
  if (!cfg.url) $('settings').open = true;

  $('btnConnect').onclick = onConnectClick;
  $('btnDisconnect').onclick = onDisconnectClick;
  $('btnSnap').onclick = () => send('snap').catch((e) => setMsg(String(e), true));
  $('btnPoll').onclick = () => send(S.polling ? 'poll,0' : 'poll,1').catch((e) => setMsg(String(e), true));
  $('btnUpload').onclick = () => upload(true);
  $('btnCsv').onclick = exportCsv;
  $('btnPurge').onclick = async () => {
    if (!confirm('시트로 전송이 끝난 기록을 이 폰에서 삭제할까요? (미전송 기록은 남습니다)')) return;
    await db.purgeSent(); renderLog();
  };
  $('btnSave').onclick = () => {
    cfg.url = $('url').value.trim(); cfg.token = $('token').value.trim();
    cfg.auto = $('auto').checked; cfg.gps = $('gps').checked; cfg.wake = $('wake').checked;
    saveCfg(); applyWake(); refreshStats(); setMsg('설정을 저장했습니다.');
    scheduleUpload(500);
  };

  await loadMeta();
  await renderLog();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  tryAutoDevice();
}
main();
