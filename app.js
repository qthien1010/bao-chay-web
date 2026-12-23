'use strict';
const $ = id => document.getElementById(id);
const STATES = ['Bình thường', 'Tiền cảnh báo', 'BÁO ĐỘNG: khói/nhiệt', 'BÁO ĐỘNG: ngọn lửa'];
const STALE_MS = 15000;
const FIELDS = [
  ['Nhiệt độ', 'temp', '°C', 1], ['Độ ẩm', 'rh', '%', 1], ['MQ-2', 'mq2_mv', 'mV', 0],
  ['Mức sáng', 'flame_dc', 'mV', 0], ['Dao động ánh sáng', 'flicker', 'mV²', 0], ['Wi-Fi', 'wifi_rssi', 'dBm', 0]];
const nodes = new Map();
let client;

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function brokerUrl(text) {
  text = text.trim();
  if (/^wss:\/\//.test(text) || /^ws:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(text)) return text;
  if (/^[a-z0-9.-]+$/i.test(text)) return `wss://${text}:8084/mqtt`;
  throw new Error('Địa chỉ server không hợp lệ');
}

function render(id) {
  const n = nodes.get(id), d = n.data, stale = Date.now() - n.at > STALE_MS;
  n.card.className = `card s${d.state}${stale ? ' stale' : ''}`;
  n.state.textContent = stale ? `MẤT TÍN HIỆU (lần cuối: ${STATES[d.state]})` : STATES[d.state];
  FIELDS.forEach(([, key, unit, digits], i) => {
    n.values[i].textContent = Number.isFinite(d[key]) ? `${d[key].toFixed(digits)} ${unit}` : '–';
  });
  n.seen.textContent = `Nhận lúc ${new Date(n.at).toLocaleTimeString('vi-VN')}`;
}

function receive(topic, payload) {
  const [, id, kind] = topic.split('/');
  if (payload.length > 4096) return;
  let d;
  try { d = JSON.parse(payload.toString()); } catch { return; }
  if (!d || !Number.isInteger(d.state) || d.state < 0 || d.state > 3) return;
  if (!nodes.has(id)) {
    if (nodes.size >= 100) return;
    const card = el('article'), state = el('div', '', 'state'), dl = el('dl'), seen = el('small');
    const values = FIELDS.map(([name]) => { const v = el('dd'); dl.append(el('dt', name), v); return v; });
    card.append(el('h2', id), state, dl, seen);
    $('nodes').append(card);
    nodes.set(id, {card, state, values, seen});
  }
  Object.assign(nodes.get(id), {data: d, at: Date.now()});
  render(id);
  if (kind === 'alert') {
    $('events').prepend(el('li', `${new Date().toLocaleTimeString('vi-VN')}: ${id}: ${STATES[d.state]}`));
    while ($('events').children.length > 30) $('events').lastChild.remove();
  }
}

// A private link "#host=...&user=..." fills the form. The fragment never reaches the web host.
// Only this broker service is accepted, so a crafted link cannot send the password elsewhere.
const link = new URLSearchParams(location.hash.slice(1));
if (/^[a-z0-9.-]+\.emqxsl\.com$/i.test(link.get('host') || '')) {
  localStorage.setItem('host', link.get('host'));
  localStorage.setItem('user', link.get('user') || '');
}
$('host').value = localStorage.getItem('host') || '';
$('user').value = localStorage.getItem('user') || '';
if ($('host').value && $('user').value) $('pass').focus();
$('login').addEventListener('submit', event => {
  event.preventDefault();
  if (client) client.end(true);
  let url;
  try { url = brokerUrl($('host').value); } catch (e) { $('status').textContent = e.message; return; }
  $('status').textContent = 'Đang kết nối…';
  // The password stays in memory only.
  client = mqtt.connect(url, {username: $('user').value, password: $('pass').value,
    reconnectPeriod: 3000, connectTimeout: 10000, protocolVersion: 4});
  let connected = false;
  client.on('connect', () => {
    connected = true;
    localStorage.setItem('host', $('host').value.trim());
    localStorage.setItem('user', $('user').value);
    client.subscribe(['htn/+/telemetry', 'htn/+/alert'], (error, granted) => {
      const ok = !error && granted.every(g => g.qos < 128);
      $('status').textContent = ok ? 'Đã kết nối server' : 'Tài khoản không có quyền xem dữ liệu';
      if (ok) { $('login').hidden = true; $('live').hidden = false; }
    });
  });
  client.on('message', receive);
  client.on('close', () => {
    if (connected) { $('status').textContent = 'Mất kết nối server, đang thử lại…'; return; }
    // Never connected: stop, so a wrong password is not retried forever.
    client.end(true);
    $('status').textContent = 'Không kết nối được. Kiểm tra địa chỉ server, tài khoản, mật khẩu và Internet.';
  });
  client.on('error', () => {});  // 'close' follows and reports it.
});
setInterval(() => nodes.forEach((_, id) => render(id)), 1000);
