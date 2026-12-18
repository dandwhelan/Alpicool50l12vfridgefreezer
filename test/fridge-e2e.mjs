// End-to-end check of the Fridge (and Power) modules in the real index.html,
// against simulated devices behind a stubbed navigator.bluetooth.
//
//   python3 -m http.server 8000 &      # from the repo root
//   node test/fridge-e2e.mjs [http://localhost:8000/]
//
// Needs Playwright with Chromium (preinstalled in Claude Code cloud sessions).
// The simulated fridge starts from the status that produces the captured
// power-off frame in PROTOCOL.md §5, so that frame is asserted byte for byte.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const URL = process.argv[2] || 'http://localhost:8000/';

function stub() {
  const sum = a => a.reduce((s, b) => s + b, 0) & 0xffff;
  const frame = (cmd, params) => { const body = [0xfe, 0xfe, params.length + 3, cmd, ...params]; const c = sum(body); return [...body, c >> 8, c & 0xff]; };
  const sim = window.__sim = { writes: [], chunks: [], mute: false, fridgeConnects: 0, powerWrites: [] };
  const st = [0, 1, 1, 2, 4, 8, 0, 2, 0, 0, 0, 0, 1, 0, 5, 100, 13, 1, 0xf0, 0xf4, 0xec, 2, 0, 0, 1, 0, 0xf1, 1, 3, 0];
  sim.st = st;

  class Char extends EventTarget {
    constructor(uuid, props, onWrite) { super(); this.uuid = uuid; this.properties = props; this.onWrite = onWrite; }
    async startNotifications() { return this; }
    emit(bytes) { const u = Uint8Array.from(bytes); this.value = new DataView(u.buffer); this.dispatchEvent(new Event('characteristicvaluechanged')); }
    async writeValueWithResponse(d) { return this.onWrite(new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d)); }
    async writeValueWithoutResponse(d) { return this.writeValueWithResponse(d); }
    async writeValue(d) { return this.writeValueWithResponse(d); }
  }
  function makeDevice(name, svcUuid, wUuid, nUuid, handler) {
    const dev = new EventTarget();
    dev.name = name; dev.id = name;
    let notify, write, svc;
    const fresh = () => {
      notify = new Char(nUuid, { notify: true }, async () => {});
      write = new Char(wUuid, { write: true, writeWithoutResponse: true }, async b => handler(b, notify));
      svc = { uuid: svcUuid, getCharacteristic: async u => (u === wUuid ? write : notify), getCharacteristics: async () => [write, notify] };
    };
    dev.gatt = {
      connected: false,
      async connect() { if (dev.refuse) throw new Error('refused'); fresh(); this.connected = true; dev.onConnect && dev.onConnect(); return this; },
      disconnect() { this.connected = false; dev.dispatchEvent(new Event('gattserverdisconnected')); },
      async getPrimaryServices() { return [svc]; },
      async getPrimaryService() { return svc; },
    };
    dev.drop = () => { dev.gatt.connected = false; dev.dispatchEvent(new Event('gattserverdisconnected')); };
    dev.notify = b => notify.emit(b);
    return dev;
  }

  let rx = [];
  const reply = (notify, f) => setTimeout(() => { for (let i = 0; i < f.length; i += 20) notify.emit(f.slice(i, i + 20)); }, 15);
  const fridge = makeDevice('A1-FFFF0000', '00001234-0000-1000-8000-00805f9b34fb', '00001235-0000-1000-8000-00805f9b34fb', '00001236-0000-1000-8000-00805f9b34fb', (b, notify) => {
    sim.chunks.push(b.length);
    rx.push(...b);
    if (rx.length < 3 || rx.length < rx[2] + 3) return;
    const f = rx.splice(0, rx[2] + 3); rx = [];
    sim.writes.push(f.map(x => x.toString(16).padStart(2, '0')).join(' '));
    if (sum(f.slice(0, -2)) !== ((f.at(-2) << 8) | f.at(-1))) { sim.badChecksum = true; return; }
    if (sim.mute) return;
    const cmd = f[3], p = f.slice(4, -2);
    if (cmd === 1) reply(notify, frame(1, st));
    else if (cmd === 5) { st[4] = p[0]; reply(notify, frame(5, [p[0]])); }
    else if (cmd === 6) { st[18] = p[0]; reply(notify, frame(6, st)); }
    else if (cmd === 2) {
      for (let i = 0; i < 14; i++) st[i] = p[i];
      for (let i = 0; i < 8; i++) st[18 + i] = p[14 + i];
      st[29] = p[22]; st[28] = p[23];
      if (st[9] === 1 && st[14] < 30) { st[14] = Math.round(st[14] * 1.8 + 32); st[26] = (Math.round(((st[26] << 24) >> 24) * 1.8 + 32)) & 0xff; }
      reply(notify, frame(2, st));
    }
  });
  fridge.onConnect = () => sim.fridgeConnects++;
  sim.fridge = fridge;

  const crc = bytes => { let t = 0xffff; for (const b of bytes) { t ^= b; for (let i = 0; i < 8; i++) t = (t & 1) ? ((t >> 1) ^ 0xa001) : (t >> 1); } return t; };
  const sreg = new Array(80).fill(0), creg = new Array(80).fill(0);
  sreg[56] = 750; sreg[6] = 120; sreg[20] = 45; sreg[41] = 512; creg[27] = 1; creg[13] = 3; creg[59] = 30; creg[67] = 900; creg[66] = 150;
  const packet = (op, regs) => { const out = [0x11, op, 0, 0, 0, 0x50]; for (const r of regs) out.push(r >> 8, r & 0xff); const c = crc(out); return [...out, c >> 8, c & 0xff]; };
  const power = makeDevice('POWER-TEST', '0000a002-0000-1000-8000-00805f9b34fb', '0000c304-0000-1000-8000-00805f9b34fb', '0000c305-0000-1000-8000-00805f9b34fb', (b, notify) => {
    sim.powerWrites.push(Array.from(b));
    if (b[1] === 4) setTimeout(() => notify.emit(packet(4, sreg)), 10);
    else if (b[1] === 3) setTimeout(() => notify.emit(packet(3, creg)), 10);
    else if (b[1] === 6) { creg[(b[2] << 8) | b[3]] = (b[4] << 8) | b[5]; setTimeout(() => notify.emit(Array.from(b)), 10); }
  });
  sim.power = power;

  Object.defineProperty(navigator, 'bluetooth', { value: {
    async requestDevice(opts) {
      sim.chooserCalls = (sim.chooserCalls || 0) + 1;
      const names = (opts.filters || []).map(f => f.namePrefix);
      return names.includes('POWER') ? power : fridge;
    },
    async getDevices() { return [fridge]; },
  } });
}

const results = [];
const check = (name, ok, detail = '') => { results.push([ok, name]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  → ' + detail}`); };

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => d.accept());
await page.addInitScript(stub);
await page.goto(URL);
const sim = expr => page.evaluate(expr);
const text = id => page.textContent('#' + id);

await page.click('#tab-fridge');
await page.click('#f-connect');
await page.waitForFunction(() => document.getElementById('f-L-current').textContent !== '--');
check('status decodes: fridge current idx14 = 5', (await text('f-L-current')) === '5', await text('f-L-current'));
check('status decodes: freezer current idx26 = -15', (await text('f-R-current')) === '-15', await text('f-R-current'));
check('targets 4 / -16', (await text('f-L-target')) === '4' && (await text('f-R-target')) === '-16');
check('home tile shows supply volts', (await text('h-fridge-meta')).includes('13.1 V'), await text('h-fridge-meta'));
check('controls enabled after connect', !(await page.isDisabled('#f-L-up')));

await page.click('#f-L-up'); await page.click('#f-L-up');
await page.waitForFunction(() => window.__sim.st[4] === 6, null, { timeout: 4000 }).catch(() => {});
check('two quick + taps reach 6 °C on the fridge', (await sim(() => window.__sim.st[4])) === 6, await sim(() => window.__sim.st[4]));
for (let i = 0; i < 5; i++) await page.click('#f-L-up');
await page.waitForTimeout(3500);
check('left target clamped at reported max 8', (await sim(() => window.__sim.st[4])) === 8, await sim(() => window.__sim.st[4]));

await page.click('#f-R-down');
await page.waitForFunction(() => window.__sim.st[18] === 0xef, null, { timeout: 4000 }).catch(() => {});
check('freezer − sends 06 EF (−17)', (await sim(() => window.__sim.writes)).includes('fe fe 04 06 ef 02 f5'));
await page.waitForFunction(() => document.getElementById('f-R-target').textContent === '-17', null, { timeout: 4000 }).catch(() => {});
check('freezer target shows −17', (await text('f-R-target')) === '-17');

// Put the simulator back on the captured state, then power off.
await sim(() => { window.__sim.st[4] = 4; window.__sim.st[18] = 0xf0; });
await page.waitForTimeout(2500);
await page.click('#f-sw-power');
await page.waitForFunction(() => window.__sim.st[1] === 0, null, { timeout: 4000 }).catch(() => {});
const capture = 'fe fe 1c 02 00 00 01 02 04 08 00 02 00 00 00 00 01 00 f0 f4 ec 02 00 00 01 00 00 03 00 05 02';
check('power-off frame matches PROTOCOL.md §5 capture byte for byte', (await sim(() => window.__sim.writes)).includes(capture));
await page.waitForFunction(() => document.getElementById('f-sw-power').textContent === 'Power OFF', null, { timeout: 4000 }).catch(() => {});
check('power button reflects off', (await text('f-sw-power')) === 'Power OFF');
await page.click('#f-sw-power');
await page.waitForFunction(() => window.__sim.st[1] === 1, null, { timeout: 4000 }).catch(() => {});
check('power back on', (await sim(() => window.__sim.st[1])) === 1);

check('every write chunk ≤ 20 bytes', (await sim(() => window.__sim.chunks)).every(n => n <= 20));
check('no BIND (cmd 00) ever sent', !(await sim(() => window.__sim.writes)).some(w => w.split(' ')[3] === '00'));
check('all frames sent have valid checksums', !(await sim(() => window.__sim.badChecksum)));

// Garbage on the notify line must not wedge reassembly.
await sim(() => { window.__sim.fridge.notify([0x12, 0xfe, 0x34]); window.__sim.st[14] = 7; });
await page.waitForFunction(() => document.getElementById('f-L-current').textContent === '7', null, { timeout: 5000 }).catch(() => {});
check('recovers from garbage bytes on notify', (await text('f-L-current')) === '7', await text('f-L-current'));

await page.click('#tab-diag');
const ages = await page.$$eval('#f-byte-table tr:last-child td', tds => tds.map(t => t.textContent));
check('byte "last Δ" row tracks changes (idx14 not "never")', ages[14] && ages[14] !== 'never', ages[14]);
await page.click('#tab-fridge');

await page.click('#f-settings-btn');
await page.click('#f-seg-unit button[data-v="1"]');
await page.waitForFunction(() => document.getElementById('f-L-unit').textContent === '°F', null, { timeout: 4000 }).catch(() => {});
check('°F switch: unit label', (await text('f-L-unit')) === '°F');
check('°F switch: left target converted 4 → 39', (await sim(() => window.__sim.st[4])) === 39, await sim(() => window.__sim.st[4]));
check('°F switch: freezer target −16 → 3', (await sim(() => window.__sim.st[18])) === 3, await sim(() => window.__sim.st[18]));
check('°F switch: hysteresis 2 → 4', (await sim(() => window.__sim.st[7])) === 4, await sim(() => window.__sim.st[7]));
await page.click('#f-seg-unit button[data-v="0"]');
await page.waitForFunction(() => document.getElementById('f-L-unit').textContent === '°C', null, { timeout: 4000 }).catch(() => {});
check('back to °C: targets 4 / −16', (await sim(() => [window.__sim.st[4], window.__sim.st[18]])).join() === '4,240');
await page.click('#f-settings-back');

// Unexpected link drop → automatic reconnect without the chooser.
await sim(() => window.__sim.fridge.drop());
await page.waitForTimeout(300);
check('drop shows reconnecting', (await text('f-text')).startsWith('Reconnecting'), await text('f-text'));
await page.waitForFunction(() => window.__sim.fridgeConnects >= 2 && document.getElementById('f-dot').classList.contains('on'), null, { timeout: 6000 }).catch(() => {});
check('auto-reconnects after a drop', (await sim(() => window.__sim.fridgeConnects)) >= 2 && (await page.$eval('#f-dot', e => e.className)) === 'dot on');

// Fridge goes silent → UI says so instead of showing stale numbers confidently.
await sim(() => { window.__sim.mute = true; });
await page.waitForFunction(() => document.getElementById('f-text').textContent.startsWith('No data'), null, { timeout: 14000 }).catch(() => {});
check('silent fridge flagged as stale', (await text('f-text')).startsWith('No data'), await text('f-text'));
await sim(() => { window.__sim.mute = false; });
await page.waitForFunction(() => document.getElementById('f-dot').classList.contains('on'), null, { timeout: 5000 }).catch(() => {});
check('stale clears when data resumes', (await page.$eval('#f-dot', e => e.className)) === 'dot on');

const before = await sim(() => window.__sim.fridgeConnects);
await page.click('#f-connect');
await page.waitForTimeout(3000);
check('user disconnect does not auto-reconnect', (await sim(() => window.__sim.fridgeConnects)) === before && (await text('f-connect')) === 'Connect');

// Power station: write echoes must not be read as a status packet; LED etc. come from the settings bank.
await page.click('#tab-power');
await page.click('#p-connect');
await page.waitForFunction(() => document.getElementById('p-soc').textContent === '75', null, { timeout: 5000 }).catch(() => {});
check('power SoC 75%', (await text('p-soc')) === '75');
await page.waitForTimeout(800);
check('LED / charge rate read from settings bank', await page.$eval('#p-led button[data-v="1"]', b => b.classList.contains('active')) && await page.$eval('#p-charge button[data-v="3"]', b => b.classList.contains('active')));
check('USB standby shows 30 min from settings reg 59', (await page.$eval('#p-usb-standby', s => s.value)) === '30');
await page.click('label:has(#p-ac) .slide');
await page.waitForTimeout(200);
check('write echo does not zero the dashboard', (await text('p-soc')) === '75', await text('p-soc'));

// Reopen the app: the last fridge reconnects without a tap (getDevices), unless the option is off.
await page.reload();
await page.waitForFunction(() => window.__sim.fridgeConnects >= 1 && document.getElementById('f-L-current').textContent !== '--', null, { timeout: 6000 }).catch(() => {});
check('reconnects to saved fridge on app open', (await sim(() => window.__sim.fridgeConnects)) >= 1 && (await text('f-L-current')) === '5', await text('f-L-current'));
check('no chooser on auto-connect', (await sim(() => window.__sim.chooserCalls || 0)) === 0);
await page.click('#tab-fridge');
await page.click('#f-settings-btn');
await page.click('label:has(#f-sw-auto) .slide');
check('reconnect option persisted off', (await page.evaluate(() => localStorage.getItem('van-fridge-auto'))) === '0');
await page.reload();
await page.waitForTimeout(2500);
check('option off: no connect on open', (await sim(() => window.__sim.fridgeConnects)) === 0 && !(await page.isChecked('#f-sw-auto')));

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter(r => !r[0]).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
