'use strict';
// One page, two sources: lab.py on the laptop (/api/snapshot) or a cloud broker (MQTT over WSS).
const $ = id => document.getElementById(id);
const STATES = ['Bình thường', 'Tiền cảnh báo', 'Báo động khói, nhiệt', 'Báo động có lửa'];
const LIMIT = {bright: 1400, flicker: 1500, hot: 55, warming: 0.05};  // lib/dsp_logic/dsp_logic.c
// Prefilled at login. Public: never put a password here.
const DEFAULTS = {host: 'f6f9e601.aka.ap-southeast-1.emqxsl.com', user: 'read'};
const STALE_MS = 15000, KEEP = 360;
const nodes = new Map();   // id -> {id, rows, at, events, sleep}
const silenced = new Set();
let selected, client, laptop = false, online = false;

const finite = Number.isFinite;
const num = (v, digits, unit) => finite(v) ? v.toLocaleString('vi-VN', {minimumFractionDigits: digits, maximumFractionDigits: digits}) + ' ' + unit : '–';
const clock = ms => new Date(ms).toLocaleTimeString('vi-VN');
function el(tag, text, attrs = {}) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}
const last = n => n.rows[n.rows.length - 1];
const CAUSES = {2: 'quang trở (D33)', 3: 'MQ-2 (D32)'};
// The node announces sleep, then goes quiet. Later telemetry proves it is awake.
const sleeping = n => n?.sleep?.state === 'sleeping' && n.at < n.sleepAt + 4000;
const stale = n => !online || Date.now() - n.at > STALE_MS;
// Losing the signal does not cancel an alarm: the node may have burnt.
const alarming = n => last(n)?.state >= 2;

function node(id) {
  if (!nodes.has(id)) {
    if (nodes.size >= 100) return;
    nodes.set(id, {id, rows: [], at: 0, events: [], sleep: null, sleepAt: 0});
    selected ??= id;
    $('node').replaceChildren(...[...nodes.keys()].map(k => el('option', k, {value: k})));
    $('node').value = selected;
    $('pick').hidden = nodes.size < 2;
  }
  return nodes.get(id);
}
const valid = d => d && Number.isInteger(d.state) && d.state >= 0 && d.state <= 3 && finite(d.ts);

/* Sound */
let audio, soundOn = localStorage.getItem('sound') !== 'off';
async function unlock() {
  try {
    audio ??= new AudioContext();
    if (audio.state !== 'running') await audio.resume();
  } catch { /* reported by renderSound */ }
  renderSound();
}
function siren() {
  if (audio?.state !== 'running') return;
  const now = audio.currentTime, osc = audio.createOscillator(), gain = audio.createGain();
  osc.type = 'square';
  osc.frequency.setValueAtTime(880, now);
  osc.frequency.setValueAtTime(660, now + 0.4);
  gain.gain.setValueAtTime(0.35, now);
  gain.gain.setValueAtTime(0.35, now + 0.75);
  gain.gain.linearRampToValueAtTime(0, now + 0.8);
  osc.connect(gain).connect(audio.destination);
  osc.start(now);
  osc.stop(now + 0.8);
}
function renderSound() {
  $('sound').textContent = soundOn ? 'Còi web: đang bật' : 'Còi web: đang tắt';
  $('sound').setAttribute('aria-pressed', soundOn);
  $('soundnote').textContent = !soundOn ? 'Báo động sẽ không kêu trên máy này.'
    : audio?.state === 'running' ? 'Kêu khi có báo động. Giữ trang này mở.'
    : 'Trình duyệt đang chặn tiếng. Bấm vào trang một lần để cho phép.';
}
$('sound').onclick = () => {
  soundOn = !soundOn;
  localStorage.setItem('sound', soundOn ? 'on' : 'off');
  unlock();
};
$('test').onclick = async () => { await unlock(); siren(); };
document.addEventListener('pointerdown', unlock);
document.addEventListener('keydown', unlock);
$('ack').onclick = () => { nodes.forEach(n => alarming(n) && silenced.add(n.id)); render(); };

let lock;
if ('wakeLock' in navigator) $('awakewrap').hidden = false;
async function keepAwake() {
  try {
    if ($('awake').checked && document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen');
    else if (!$('awake').checked) { await lock?.release(); lock = null; }
  } catch { $('awake').checked = false; }
}
$('awake').onchange = keepAwake;
document.addEventListener('visibilitychange', keepAwake);

function tick() {
  let ring = false;
  nodes.forEach(n => {
    if (!alarming(n)) silenced.delete(n.id);
    else if (!silenced.has(n.id)) ring = true;
  });
  if (ring && soundOn) { siren(); navigator.vibrate?.(400); }
  document.title = [...nodes.values()].some(alarming) ? 'BÁO ĐỘNG CHÁY' : 'Giám sát báo cháy';
  render();
}

/* Charts */
const NS = 'http://www.w3.org/2000/svg';
const CHARTS = [
  {box: 'charts', title: 'Nhiệt độ', min: 5, series: [['temp', '°C', 1]]},
  {box: 'charts', title: 'Độ ẩm', min: 5, series: [['rh', '%', 1]]},
  {box: 'charts', title: 'MQ-2 (khí, khói)', min: 100, series: [['mq2_mv', 'mV', 0]]},
  {box: 'charts', title: 'Mức sáng', min: 200, limit: LIMIT.bright, series: [['flame_dc', 'mV', 0]]},
  {box: 'power', title: 'Dòng điện INA219', min: 20, signed: true, series: [['curr_ma', 'mA', 0]]},
  {box: 'power', title: 'Điện áp INA219', min: 500, series: [['bus_mv', 'mV', 0]]}];
for (const c of CHARTS) {
  const wrap = el('div'), head = el('div', undefined, {class: 'ch'});
  c.value = el('span');
  c.svg = document.createElementNS(NS, 'svg');
  c.svg.setAttribute('role', 'img');
  c.svg.setAttribute('aria-label', c.title);
  head.append(el('h3', c.title), c.value);
  wrap.append(head, c.svg);
  $(c.box).append(wrap);
}
function svg(parent, tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  parent.append(e);
}
function plot(c, rows) {
  c.value.textContent = c.series.map(([k, unit, digits]) => num(rows[rows.length - 1]?.[k], digits, unit)).join(' / ');
  const w = c.svg.clientWidth, h = 170;
  if (!w) return;
  c.svg.replaceChildren();
  c.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const values = rows.flatMap(r => c.series.map(([k]) => r[k])).filter(finite);
  if (!values.length) { svg(c.svg, 'text', {x: 0, y: h / 2}, 'Chưa có số đo'); return; }
  const lo = Math.min(...values), hi = Math.max(...values), span = Math.max((hi - lo) * 1.15, c.min);
  let low = (lo + hi - span) / 2;
  if (!c.signed && lo >= 0) low = Math.max(0, low);
  const end = rows[rows.length - 1].ts, width = Math.max(end - rows[0].ts, 60000), left = 46;
  const x = ts => left + (w - left - 4) * (1 - (end - ts) / width), y = v => 10 + (h - 36) * (1 - (v - low) / span);
  for (let i = 0; i <= 2; ++i) {
    const v = low + span * i / 2;
    svg(c.svg, 'line', {x1: left, x2: w, y1: y(v), y2: y(v), stroke: 'var(--line)'});
    svg(c.svg, 'text', {x: left - 6, y: y(v) + 4, 'text-anchor': 'end'}, v.toLocaleString('vi-VN', {maximumFractionDigits: span < 20 ? 1 : 0}));
  }
  if (c.limit > low && c.limit < low + span) {
    svg(c.svg, 'line', {x1: left, x2: w, y1: y(c.limit), y2: y(c.limit), stroke: 'var(--red)', 'stroke-dasharray': '5 4'});
    svg(c.svg, 'text', {x: w - 2, y: y(c.limit) - 5, 'text-anchor': 'end', style: 'fill:var(--red)'}, 'Ngưỡng ' + c.limit);
  }
  c.series.forEach(([k], i) => {
    let path = '', pen = 'M';
    for (const r of rows) {
      if (!finite(r[k])) { pen = 'M'; continue; }
      path += `${pen}${x(r.ts).toFixed(1)} ${y(r[k]).toFixed(1)}`;
      pen = 'L';
    }
    svg(c.svg, 'path', {d: path, fill: 'none', stroke: i ? 'var(--orange)' : 'var(--blue)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'});
  });
  const tip = rows[rows.length - 1], key = c.series[0][0];
  if (finite(tip[key])) svg(c.svg, 'circle', {cx: x(tip.ts), cy: y(tip[key]), r: 4, fill: 'var(--blue)'});
  svg(c.svg, 'text', {x: left, y: h - 4}, `${Math.round(width / 1000)} giây trước`);
  svg(c.svg, 'text', {x: w - 2, y: h - 4, 'text-anchor': 'end'}, 'bây giờ');
}

/* Status */
const GAUGES = [['Mức sáng', 'flame_dc', LIMIT.bright, 'mV', 0], ['Dao động ánh sáng', 'flicker', LIMIT.flicker, 'mV²', 0], ['Nhiệt độ', 'temp', LIMIT.hot, '°C', 1]];
const gaugeViews = GAUGES.map(([name]) => {
  const g = el('div', undefined, {class: 'gauge'}), top = el('div'), value = el('b'), track = el('div', undefined, {class: 'track'}), fill = el('div', undefined, {class: 'fill'});
  top.append(el('span', name), value);
  track.append(fill, el('i'));
  g.append(top, track);
  $('gauges').append(g);
  return {value, fill};
});
const FIGURES = [['Nhiệt độ', 'temp', 1, '°C'], ['Độ ẩm', 'rh', 1, '%'], ['MQ-2', 'mq2_mv', 0, 'mV'], ['Tốc độ nhiệt', 'dT', 2, '°C/s'], ['Sóng Wi-Fi', 'wifi_rssi', 0, 'dBm']];
const figureViews = FIGURES.map(([name]) => {
  const box = el('div'), value = el('b');
  box.append(el('span', name), value);
  $('figures').append(box);
  return value;
});

function reason(d) {
  const seen = [];
  if (d.flame_dc >= LIMIT.bright) seen.push('ánh sáng mạnh');
  if (d.flicker >= LIMIT.flicker) seen.push('ánh sáng chập chờn');
  if (d.temp >= LIMIT.hot) seen.push('nhiệt độ quá cao');
  else if (d.dT >= LIMIT.warming) seen.push('nhiệt độ đang tăng');
  const list = seen.join(', ');
  if (d.state === 0) return list ? `Có ${list}, nhưng chưa đủ rõ hoặc đủ lâu để cảnh báo.` : 'Không có dấu hiệu vượt ngưỡng.';
  if (d.state === 1) return (list ? `Có dấu hiệu: ${list}.` : 'Khí, nhiệt độ hoặc độ ẩm vừa thay đổi nhanh.') + ' Chưa đủ để báo động, còi trên kit vẫn tắt.';
  return (list ? `Dấu hiệu: ${list}. ` : '') + 'Còi và đèn trên kit đang bật. Kiểm tra khu vực ngay.';
}

function render() {
  const n = nodes.get(selected), d = n && last(n);
  const lost = n && stale(n), asleep = online && sleeping(n);
  document.body.classList.toggle('alarm', !!d && alarming(n));
  document.body.dataset.level = !d ? '' : alarming(n) ? d.state : lost || asleep ? '' : d.state;
  const others = [...nodes.values()].filter(m => m !== n && alarming(m)).map(m => m.id);
  $('ack').hidden = ![...nodes.values()].some(m => alarming(m) && !silenced.has(m.id));
  renderSleep(n);
  if (!d) {
    $('state').textContent = asleep ? 'Kit đang ngủ' : 'Chờ dữ liệu';
    $('why').textContent = asleep ? 'Chiếu sáng quang trở, đưa khí tới MQ-2 hoặc nhấn EN để đánh thức.' : online ? 'Đã nối server, chưa có bản tin nào từ kit. Kiểm tra nguồn và Wi-Fi của kit.' : '';
    return;
  }
  const text = asleep && !alarming(n) ? 'Kit đang ngủ' : lost && !alarming(n) ? 'Mất tín hiệu' : STATES[d.state];
  if ($('state').textContent !== text) $('state').textContent = text;
  $('why').textContent = (others.length ? `BÁO ĐỘNG tại ${others.join(', ')}. ` : '') +
    (asleep ? 'Chiếu sáng quang trở, đưa khí tới MQ-2 hoặc nhấn EN để đánh thức. Số liệu bên dưới là lần cuối.'
      : lost ? `Trạng thái cuối: ${STATES[d.state].toLowerCase()}. Hiện không biết tình trạng của kit.` : reason(d)) +
    (!lost && !asleep && CAUSES[n.sleep?.wake_cause] && d.ts < 60000 ? ` Vừa thức dậy do ${CAUSES[n.sleep.wake_cause]}.` : '') +
    (d.climate_ok === false ? ' Cảm biến nhiệt ẩm đang lỗi.' : '') +
    (!lost && d.gas_ready === false ? ' MQ-2 đang làm nóng, chưa xét khí.' : '');
  $('seen').textContent = `${n.id}, nhận lúc ${clock(n.at)}`;
  GAUGES.forEach(([, k, limit, unit, digits], i) => {
    gaugeViews[i].value.textContent = num(d[k], digits, unit);
    gaugeViews[i].fill.style.width = `${finite(d[k]) ? Math.min(100, Math.max(0, d[k] / limit * 66.667)) : 0}%`;
  });
  FIGURES.forEach(([, k, digits, unit], i) => { figureViews[i].textContent = num(d[k], digits, unit); });
  CHARTS.forEach(c => plot(c, n.rows));
  $('tech').textContent = [d.wifi_ip && `IP của kit: ${d.wifi_ip}`, finite(d.missed_samples) && `mẫu bị lỡ: ${d.missed_samples}`,
    d.meter_ok === false && 'INA219 chưa có số đo hợp lệ'].filter(Boolean).join('. ');
  const events = [...nodes.values()].flatMap(m => m.events).sort((a, b) => b.when - a.when).slice(0, 20);
  $('noevents').hidden = !!events.length;
  $('eventtable').hidden = !events.length;
  $('events').replaceChildren(...events.map(e => {
    const tr = el('tr'), td = el('td');
    td.append(el('span', undefined, {class: 'dot', 'data-s': e.state}), STATES[e.state]);
    tr.append(el('td', clock(e.when)), td, el('td', e.id));
    return tr;
  }));
}
$('node').onchange = () => { selected = $('node').value; render(); };
$('power').closest('details').addEventListener('toggle', render);
addEventListener('resize', render);
function setLink(ok, text) {
  online = ok === true;
  $('link').dataset.ok = ok;
  $('link').textContent = text;
}

/* Sleep schedule: through lab.py, or straight to the broker if the account may publish. */
let sentId, sentAt = 0;
function blocker(n) {
  const s = n.sleep, d = last(n);
  if (!s.enabled || !d || stale(n)) return '';
  const now = new Date(Date.now() + s.utc_offset_min * 60000), m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const inside = s.start_min < s.end_min ? m >= s.start_min && m < s.end_min : m >= s.start_min || m < s.end_min;
  if (!inside) return ' Đang ngoài khung giờ ngủ.';
  if (d.climate_ok === false) return ' Chưa ngủ vì cảm biến nhiệt ẩm đang lỗi.';
  if (d.gas_ready === false) return ' Chưa ngủ vì MQ-2 đang làm nóng, khoảng 3 phút sau khi khởi động.';
  if (d.state !== 0) return ' Chưa ngủ vì chưa ở mức Bình thường. Thử che quang trở.';
  if (s.inputs_clear === false) return ' Chưa ngủ vì chân đánh thức đang kích hoạt. Kiểm tra quang trở và ngõ DO của MQ-2.';
  return ` Đang chờ đủ ${s.quiet_s} giây bình thường.`;
}
let desired, sleepDirty = false, offset = 420;
const asTime = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const asMinute = text => { const [h, m] = text.split(':').map(Number); return h * 60 + m; };
$('sleepform').addEventListener('input', () => { sleepDirty = true; });
function renderSleep(n) {
  const s = n?.sleep, shown = laptop ? desired : s;
  $('sleepform').hidden = !laptop && !s?.supported;
  if (shown && !sleepDirty && !(sentId && s?.config_id !== sentId)) {
    $('sleep-enabled').checked = shown.enabled;
    $('sleep-start').value = asTime(shown.start_min);
    $('sleep-end').value = asTime(shown.end_min);
    $('sleep-quiet').value = shown.quiet_s;
  }
  let text = 'Chưa nhận trạng thái ngủ từ kit.';
  if (s && !s.supported) text = 'Firmware đang chạy không có lịch ngủ, kit giám sát liên tục.';
  else if (s) {
    text = s.enabled ? `Kit được phép ngủ từ ${asTime(s.start_min)} đến ${asTime(s.end_min)}, sau ${s.quiet_s} giây bình thường.` : 'Lịch ngủ đang tắt.';
    text += s.clock_synced ? ' Đã đồng bộ giờ.' : ' Chưa đồng bộ giờ nên kit chưa ngủ theo lịch.';
    if (laptop && desired) text += s.config_id === desired.id ? ' Kit đã nhận lịch mới nhất.' : ' Lịch mới đang chờ kit nhận.';
    text += sleeping(n) ? ' Kit đang ngủ.' : blocker(n);
    const cause = CAUSES[s.wake_cause];
    if (cause) text += ` Lần thức gần nhất do ${cause}.`;
  }
  $('sleepstate').textContent = text;
  if (sentId && s) {
    if (s.config_id === sentId) { sentId = undefined; $('sleepresult').textContent = 'Kit đã nhận lịch mới.'; }
    else if (Date.now() - sentAt > 12000 && !sleeping(n)) $('sleepresult').textContent = 'Kit chưa xác nhận lịch. Tài khoản này có thể chỉ được xem, hoặc kit đang mất mạng.';
  }
}
$('sleepform').addEventListener('submit', async event => {
  event.preventDefault();
  $('sleep-save').disabled = true;
  try {
    const config = {enabled: $('sleep-enabled').checked, start_min: asMinute($('sleep-start').value), end_min: asMinute($('sleep-end').value),
      quiet_s: Number($('sleep-quiet').value), utc_offset_min: laptop ? offset : -new Date().getTimezoneOffset()};
    if (config.start_min === config.end_min) throw Error('Giờ bắt đầu và kết thúc phải khác nhau.');
    if (!laptop) {
      const id = crypto.randomUUID();
      // Retained, so a sleeping node still receives it after waking.
      await client.publishAsync(`htn/${selected}/sleep/config`, JSON.stringify({...config, id}), {qos: 1, retain: true});
      sentId = id;
      sentAt = Date.now();
      sleepDirty = false;
      $('sleepresult').textContent = 'Đã gửi, đang chờ kit xác nhận…';
      return;
    }
    const response = await fetch('api/sleep-config', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(config)});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Không lưu được lịch');
    desired = result.desired;
    sleepDirty = false;
    $('sleepresult').textContent = 'Đã lưu trên laptop. Nếu kit đang ngủ, lịch mới có hiệu lực sau khi kit thức.';
  } catch (error) { $('sleepresult').textContent = error.message; }
  finally { $('sleep-save').disabled = false; }
});

/* Source 1: lab.py on this laptop */
function useSnapshot(s) {
  desired = s.sleep.desired;
  offset = s.sleep.laptop_utc_offset_min;
  const newest = s.records[s.records.length - 1];
  setLink(s.online, s.online ? 'MQTT trên laptop đã nối' : 'Laptop chưa nối được MQTT');
  if (!newest) return;
  const id = newest.device && newest.device !== 'local' ? newest.device : newest.source;
  if (!nodes.has(id)) { nodes.clear(); selected = undefined; }
  const n = node(id);
  n.rows = s.records;
  n.at = Date.now() - s.age_s * 1000;
  n.sleep = s.sleep.device;
  n.sleepAt = (n.sleep?.received_at || 0) * 1000;
  n.events = s.events.map(e => ({id: e.device && e.device !== 'local' ? e.device : e.source, state: e.state, when: e.received_at * 1000}));
}
async function poll() {
  try {
    const response = await fetch('api/snapshot', {cache: 'no-store'});
    if (!response.ok) throw Error();
    useSnapshot(await response.json());
  } catch { setLink(false, 'Mất kết nối với lab.py'); }
  setTimeout(poll, 1000);
}

/* Source 2: cloud broker */
function brokerUrl(text) {
  text = text.trim();
  if (/^wss:\/\//.test(text) || /^ws:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(text)) return text;
  if (/^[a-z0-9.-]+$/i.test(text)) return `wss://${text}:8084/mqtt`;
  throw Error('Địa chỉ server không hợp lệ');
}
function receive(topic, payload) {
  const [, id, kind, sub] = topic.split('/');
  if (payload.length > 4096) return;
  let d;
  try { d = JSON.parse(payload.toString()); } catch { return; }
  if (kind === 'sleep') {
    if (sub !== 'status' || !d || typeof d.supported !== 'boolean') return;
    const n = node(id);
    if (n) { n.sleep = d; n.sleepAt = Date.now(); }
    return;
  }
  if (!valid(d)) return;
  const n = node(id);
  if (!n) return;
  if (n.rows.length && d.ts < last(n).ts) n.rows = [];  // restarted
  n.rows.push(d);
  if (n.rows.length > KEEP) n.rows.shift();
  n.at = Date.now();
  if (kind === 'alert') {
    n.events.push({id, state: d.state, when: n.at});
    if (n.events.length > 50) n.events.shift();
  }
}
function showLogin(message = '') {
  $('login').hidden = false;
  $('live').hidden = $('logout').hidden = true;
  $('loginmsg').textContent = message;
  setLink('', 'Chưa đăng nhập');
}
function connect(event) {
  event.preventDefault();
  client?.end(true);
  let url, connected = false;
  try { url = brokerUrl($('host').value); } catch (e) { $('loginmsg').textContent = e.message; return; }
  $('loginmsg').textContent = '';
  setLink('', 'Đang kết nối…');
  // The password stays in memory only.
  client = mqtt.connect(url, {username: $('user').value, password: $('pass').value, reconnectPeriod: 3000, connectTimeout: 10000, protocolVersion: 4});
  const mine = client;
  client.on('connect', () => {
    connected = true;
    localStorage.setItem('host', $('host').value.trim());
    localStorage.setItem('user', $('user').value);
    mine.subscribe('htn/+/sleep/status', () => {});  // optional
    mine.subscribe(['htn/+/telemetry', 'htn/+/alert'], (error, granted) => {
      if (error || granted.some(g => g.qos > 2)) {
        mine.end(true);
        showLogin('Tài khoản này không có quyền xem dữ liệu.');
        return;
      }
      $('login').hidden = true;
      $('live').hidden = $('logout').hidden = false;
      setLink(true, 'Đã nối server');
      render();
    });
  });
  client.on('message', receive);
  client.on('close', () => {
    if (mine !== client) return;
    if (connected) { setLink(false, 'Mất kết nối server, đang thử lại…'); return; }
    // Never connected: stop, so a wrong password is not retried forever.
    mine.end(true);
    showLogin('Không kết nối được. Kiểm tra mật khẩu, tài khoản, địa chỉ server và Internet.');
  });
  client.on('error', () => {});  // 'close' follows and reports it.
}
$('loginform').addEventListener('submit', connect);
$('logout').onclick = () => {
  const old = client;
  client = undefined;
  old?.end(true);
  nodes.clear();
  silenced.clear();
  selected = undefined;
  $('pass').value = '';
  showLogin();
};

async function start() {
  // Private link "#host=...&user=..." fills the form. The fragment never reaches the web host.
  // Only this broker service is accepted, so a crafted link cannot send the password elsewhere.
  const link = new URLSearchParams(location.hash.slice(1));
  if (/^[a-z0-9.-]+\.emqxsl\.com$/i.test(link.get('host') || '')) {
    localStorage.setItem('host', link.get('host'));
    localStorage.setItem('user', link.get('user') || '');
  }
  $('host').value = localStorage.getItem('host') || DEFAULTS.host;
  $('user').value = localStorage.getItem('user') || DEFAULTS.user;
  if (['localhost', '127.0.0.1'].includes(location.hostname)) {
    try {
      const response = await fetch('api/snapshot', {cache: 'no-store'});
      laptop = response.ok && Array.isArray((await response.json()).records);
    } catch { /* plain static hosting */ }
  }
  if (laptop) { $('live').hidden = false; poll(); }
  else { showLogin(); if ($('host').value && $('user').value) $('pass').focus(); }
  renderSound();
  setInterval(tick, 1000);
}
start();
