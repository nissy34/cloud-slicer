// The add-on and the person's printers, against pretend printers only (NOTHING
// here touches hardware): a pretend U1 behind the real bridge (Go) and a local
// relay (wrangler dev), and a pretend Klipper printer reached directly, with a
// stand-in site that lists them. Status, upload only, and upload and print,
// which asks on screen every time and starts nothing on a no.
//   node build.mjs && node --test test/printers.test.mjs
// Needs Go, and npm ci in apps/device-relay and apps/web (the bridge test helpers).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { bridgeConfig, bridgeProgram, browserKey, startBridge } from '../../web/test/device/go-bridge.mjs';
import { startMockPrinter } from '../../web/test/device/mock-printer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, '../../../fixtures');
const dir = mkdtempSync(join(tmpdir(), 'mcp-printers-'));
const RELAY_PORT = 8797;
const relay = `http://127.0.0.1:${RELAY_PORT}`;
const TOKEN = 'test-token';
const cfg = { relay, bridgeId: 'mcp-test-bridge', key: 'mcp-test-key-0123456789', printers: [] };
let u1, voron, bridge, relayProc, site, client, plain;
const asked = [];
/** What the person answers on screen. */
let answer = 'decline';
const prompts = [];

async function connect(capabilities) {
  const c = new Client({ name: 'test', version: '1' }, { capabilities });
  if (capabilities.elicitation)
    c.setRequestHandler(ElicitRequestSchema, (req) => {
      prompts.push(req.params.message);
      return { action: answer, ...(answer === 'accept' && { content: {} }) };
    });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(here, '../dist/server.mjs')],
      env: { ...process.env, CLOUD_SLICER_SITE: `http://127.0.0.1:${site.address().port}`, CLOUD_SLICER_ACCOUNT_FILE: join(dir, 'account.json'), CLOUD_SLICER_WAIT_MS: '1000', CLOUD_SLICER_ADDON_RELEASE: 'http://127.0.0.1:9' },
      stderr: 'inherit',
    }),
  );
  return c;
}

async function tool(c, name, args = {}) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  const body = r.content[0].text;
  if (r.isError) return { error: body };
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

const until = async (what, fn, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (await fn()) return;
  assert.fail(`timed out waiting for ${what}`);
};

before(async () => {
  u1 = await startMockPrinter({ hostname: 'U1-mcp', printStep: 0.0005 });
  voron = await startMockPrinter({ generic: true, hostname: 'voron-mcp', printStep: 0.0005 });
  cfg.printers = [{ id: 'u1', name: 'U1-mcp', url: u1.url, apiKey: '' }];
  relayProc = spawn('npx', ['wrangler', 'dev', '--port', String(RELAY_PORT), '--ip', '127.0.0.1', '--persist-to', join(dir, 'relay')], {
    cwd: resolve(here, '../../device-relay'),
    stdio: 'pipe',
    detached: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  let log = '';
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`relay did not start:\n${log}`)), 90_000);
    const watch = (d) => (log += d) && /Ready on/.test(log) && (clearTimeout(timer), ok());
    relayProc.stdout.on('data', watch);
    relayProc.stderr.on('data', watch);
  });
  bridge = startBridge(bridgeProgram(), bridgeConfig(cfg));
  const devices = [
    { id: 'p1', name: 'My U1', preset: 'Snapmaker U1 (0.4 nozzle)', url: '', hasApiKey: true, extra: { kind: 'bridge', relay, bridgeId: cfg.bridgeId, printer: 'u1' }, version: 1, updatedAt: 1 },
    { id: 'b1', name: 'Bridge on the PC', preset: '', url: '', hasApiKey: true, extra: { kind: 'bridge-agent', relay, bridgeId: cfg.bridgeId }, version: 1, updatedAt: 1 },
    { id: 'p2', name: 'Voron', preset: '', url: voron.url, hasApiKey: false, extra: { kind: 'direct' }, version: 1, updatedAt: 1 },
  ];
  site = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'Sign in first' });
    if (req.url === '/api/me') return send(200, { user: { name: 'Alice', email: 'alice@example.com' } });
    if (req.url === '/api/presets') return send(200, { presets: [] });
    if (req.url === '/api/devices') return send(200, { devices });
    if (req.url === '/api/devices/p1/secret' || req.url === '/api/devices/b1/secret') return send(200, { apiKey: browserKey(cfg.key) });
    if (req.url === '/api/devices/p2/secret') return send(200, { apiKey: null });
    // A local relay takes no tickets.
    if (req.url === '/api/relay/ticket') return send(503, { error: 'no tickets here' });
    send(404, { error: 'not here' });
  });
  await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
  writeFileSync(join(dir, 'account.json'), JSON.stringify({ site: `http://127.0.0.1:${site.address().port}`, token: TOKEN }));
  client = await connect({ elicitation: {} });
  plain = await connect({});
});

after(async () => {
  await client?.close();
  await plain?.close();
  bridge?.stop();
  if (relayProc) process.kill(-relayProc.pid);
  site?.close();
  await u1?.close();
  await voron?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('lists the account\'s printers, and how one is doing through its bridge', async () => {
  assert.deepEqual(await tool(client, 'printers'), [
    { name: 'My U1', preset: 'Snapmaker U1 (0.4 nozzle)', through: 'bridge' },
    { name: 'Voron', through: 'direct' },
  ]);
  assert.match((await tool(client, 'printer_status')).error, /Say which printer: My U1, Voron/);
  const s = await tool(client, 'printer_status', { printer: 'my u1' });
  assert.equal(s.connection, 'online', JSON.stringify(s));
  assert.equal(s.state, 'standby');
  assert.ok(s.temperatures.some((t) => /bed/i.test(t.name)), JSON.stringify(s.temperatures));
  assert.deepEqual(
    s.filaments.map((f) => [f.material, f.loaded]),
    [['PLA', true], ['PETG', true], ['PLA', true], ['not set', false]],
  );
  // What an AI app needs to pick the filament preset: the sub-type, the name desktop
  // matches presets by, and the preset the slicer would use (desktop's Sync filaments).
  assert.deepEqual(
    s.filaments.map((f) => [f.subType, f.brand, f.name, f.preset]),
    [
      ['Matte', 'Snapmaker', 'Snapmaker PLA Matte', 'Snapmaker PLA Matte @U1 0.4 nozzle'],
      ['Basic', 'Generic', 'Generic PETG Basic', 'Generic PETG @U1 0.4 nozzle'],
      ['Basic', 'Generic', 'Generic PLA Basic', 'Generic PLA @U1 0.4 nozzle'],
      [undefined, undefined, undefined, undefined],
    ],
  );
  assert.equal(s.presetsFor, 'Snapmaker U1 (0.4 nozzle)');
  assert.equal(s.presetsNote, undefined);
});

test('bridges: running and its version; Update now asks every time, and the bridge answers it', async () => {
  const [b] = await tool(client, 'bridges');
  assert.equal(b.bridge, 'Bridge on the PC', JSON.stringify(b));
  assert.equal(b.running, true, JSON.stringify(b));
  assert.match(b.version, /^\d+/);
  assert.deepEqual(b.printers, ['U1-mcp']);
  answer = 'decline';
  const no = await tool(client, 'update_bridge');
  assert.equal(no.updating, false, JSON.stringify(no));
  assert.match(prompts.at(-1), /^Update the bridge "Bridge on the PC" to the newest version\?/);
  // Yes: the bridge itself answers (this test one wasn't set up to start with its computer, so it says why it can't).
  answer = 'accept';
  const yes = await tool(client, 'update_bridge', { bridge: 'pc' });
  answer = 'decline';
  assert.match(yes.error ?? '', /can't update itself/, JSON.stringify(yes));
  // Without a popup: a code to ask in the chat first.
  const chat = await tool(plain, 'update_bridge');
  assert.match(chat.confirm, /^\d{6}$/, JSON.stringify(chat));
  assert.equal(chat.done, false);
  assert.equal((await tool(client, 'printer_status', { printer: 'My U1' })).connection, 'online', 'its printers are still reached');
  prompts.length = 0;
});

test('errors while printing: the U1\'s own errors on the first look, and Klipper\'s error lines, even from before the add-on looked', async () => {
  // A fresh add-on (its own connection): the very first status must already carry what the printer holds.
  const fresh = await connect({});
  try {
    u1.setExceptions([{ id: 523, index: 1, code: 0, level: 2, message: 'runout' }]);
    u1.say('!! Move out of range: 300.000 10.000 0.300 [0.000]');
    const s = await tool(fresh, 'printer_status', { printer: 'My U1' });
    assert.deepEqual(s.errors, ['Filament Anomaly: Filament runout detected in Toolhead 2. Try reloading filament, then tap the play button to resume the print job. (error code 0002 0523 0001 0000)'], JSON.stringify(s));
    assert.equal(s.attention, 'The printer reports a problem: see errors.');
    assert.deepEqual(s.consoleErrors?.map((e) => e.text), ['Move out of range: 300.000 10.000 0.300 [0.000]'], JSON.stringify(s));
    // While the connection is open: a new error line and a one-off announcement show on the next look.
    u1.say('!! Must home axis first: 0.000 0.000 10.000 [0.000]');
    u1.announceException({ id: 999, index: 0, code: 3, level: 3, message: 'Mock printer says no' });
    await until('the new errors', async () => {
      const n = await tool(fresh, 'printer_status', { printer: 'My U1' });
      return n.consoleErrors?.length === 2 && n.errors?.some((e) => /Mock printer says no/.test(e));
    });
    u1.setExceptions([]);
    await until('errors cleared', async () => !(await tool(fresh, 'printer_status', { printer: 'My U1' })).errors?.some((e) => /runout/.test(e)));
  } finally {
    await fresh.close();
  }
});

test('a still picture from the camera: the U1\'s own camera through the bridge; directly, every camera or a named one', async () => {
  const shot = async (args) => {
    const r = await client.callTool({ name: 'printer_camera', arguments: args }, undefined, { timeout: 60_000 });
    assert.ok(!r.isError, r.content[0].text);
    return r.content;
  };
  const [u1Text, u1Pic] = await shot({ printer: 'My U1' });
  assert.equal(u1Pic.type, 'image');
  assert.match(u1Pic.mimeType, /^image\//);
  assert.ok(Buffer.from(u1Pic.data, 'base64').length > 100, 'a real picture');
  assert.match(u1Text.text, /My U1, Camera/);
  const [voronText, voronPic, ...rest] = await shot({ printer: 'Voron', camera: 'nozzle' });
  assert.match(voronText.text, /Voron, nozzle/);
  assert.equal(voronPic.type, 'image');
  assert.equal(rest.length, 0, 'only the named camera');
  const all = await shot({ printer: 'Voron' });
  assert.deepEqual(all.filter((x) => x.type === 'text').map((x) => x.text), ['Voron, case, just now:', 'Voron, nozzle, just now:'], 'one picture from each camera');
  assert.equal(all.filter((x) => x.type === 'image').length, 2);
  const missing = await client.callTool({ name: 'printer_camera', arguments: { printer: 'Voron', camera: 'garage' } });
  assert.match(missing.content[0].text, /No camera called garage\. Voron has: case, nozzle/);
});

test('upload only puts the file on the printer and starts nothing', async () => {
  const sliced = await tool(client, 'open_model', { path: resolve(fixtures, 'tetrahedron.stl') });
  assert.ok(!sliced.error, sliced.error);
  const { gcodeFile, error } = await tool(client, 'slice', { out: dir });
  assert.ok(!error, error);
  const sent = await tool(client, 'send_to_printer', { printer: 'My U1' });
  assert.equal(sent.sent, true, JSON.stringify(sent));
  assert.equal(sent.started, false);
  assert.ok(u1.files.has(sent.path), `${sent.path} on the printer`);
  assert.equal(u1.state.print_stats.state, 'standby');
  assert.equal(prompts.length, 0, 'upload only asks nothing');
  // A printer reached directly takes it too.
  const direct = await tool(client, 'send_to_printer', { printer: 'Voron', file: gcodeFile });
  assert.equal(direct.sent, true, JSON.stringify(direct));
  assert.ok(voron.files.has(direct.path));
  assert.equal(voron.state.print_stats.state, 'standby');
  assert.equal(voron.files.has('cube.gcode'), false, 'nothing was sent');
});

test('upload and print asks every time: no sends nothing, yes uploads and starts it the U1 way', async () => {
  for (const f of [...u1.files.keys()]) if (f !== 'calibration_cube.gcode') u1.files.delete(f);
  answer = 'decline';
  const no = await tool(client, 'send_to_printer', { printer: 'My U1', print: true });
  assert.equal(no.started, false, JSON.stringify(no));
  assert.equal(no.sent, false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Start printing .* on My U1\?/);
  assert.match(prompts[0], /filament 1 \(PLA\) from T1/);
  assert.deepEqual([...u1.files.keys()], ['calibration_cube.gcode'], 'nothing was uploaded');
  assert.equal(u1.state.print_stats.state, 'standby');

  answer = 'accept';
  const yes = await tool(client, 'send_to_printer', { printer: 'My U1', print: true });
  assert.equal(yes.started, true, JSON.stringify(yes));
  assert.equal(prompts.length, 2, 'asked again');
  await until('the pretend U1 to print', () => u1.state.print_stats.state === 'printing');
  assert.ok(u1.scripts.some((s) => /SET_PRINT_USED_EXTRUDERS/.test(s)), 'the U1 is told which heads the file uses');
  assert.equal(u1.stats.localPrints.at(-1)?.path ?? u1.stats.localPrints.at(-1)?.filename, yes.path);

  // Busy: refused before anything is asked or sent.
  await until('the add-on to see it print', async () => (await tool(client, 'printer_status', { printer: 'My U1' })).state === 'printing');
  const busy = await tool(client, 'send_to_printer', { printer: 'My U1', print: true });
  assert.match(busy.error, /already printing/);
  assert.equal(prompts.length, 2);
});

test('controls: pause, resume and stop ask first; light and fans don\'t; heat, home and tool heads ask', async () => {
  const control = (action, args = {}) => tool(client, 'printer_control', { printer: 'My U1', action, ...args });
  const seen = (state) => until(`the add-on to see ${state}`, async () => (await tool(client, 'printer_status', { printer: 'My U1' })).state === state);
  let asked = prompts.length;
  answer = 'decline';
  assert.equal((await control('pause')).done, false);
  assert.equal(prompts.length, ++asked);
  assert.match(prompts.at(-1), /Pause the print of .* on My U1\?/);
  assert.equal(u1.state.print_stats.state, 'printing', 'a no leaves it printing');
  answer = 'accept';
  assert.equal((await control('pause')).done, 'Paused');
  await seen('paused');
  assert.equal((await control('resume')).done, 'Resumed');
  await seen('printing');
  assert.equal((await control('stop')).done, 'Stopped');
  await seen('cancelled');
  asked = prompts.length;

  // No question for the light or a fan.
  assert.equal((await control('light', { on: true })).done, 'Light on');
  assert.ok(u1.scripts.some((x) => /SET_LED LED=cavity_led WHITE=1/.test(x)));
  assert.match((await control('fan', { fan: 'Part cooling', percent: 50 })).done, /50%/);
  assert.ok(u1.scripts.includes('M106 S128'));
  assert.equal(prompts.length, asked, 'nothing asked for the light and fan');

  // Heating, homing and the tool heads ask; a no sends nothing.
  answer = 'decline';
  const before = u1.scripts.length;
  assert.equal((await control('heat', { heater: 'bed', target: 60 })).done, false);
  assert.equal(u1.scripts.length, before, 'a no sends nothing');
  answer = 'accept';
  assert.match((await control('heat', { heater: 'bed', target: 60 })).done, /60 °C/);
  assert.ok(u1.scripts.some((x) => /heater_bed.*60|M140 S60/i.test(x)), u1.scripts.slice(-3).join(' | '));
  assert.match((await control('heat', { heater: 'bed', target: 0 })).done, /off/);
  assert.equal((await control('home')).done, 'Homed');
  await until('status to say what is homed', async () => (await tool(client, 'printer_status', { printer: 'My U1' })).homedAxes === 'xyz');
  // A slow command (a real U1 homes for about a minute) answers before the AI app gives up.
  u1.slow.gcodeMs = 3000;
  const t0 = Date.now();
  const slowHome = await control('home');
  assert.ok(Date.now() - t0 < 2900, 'answered before the printer finished');
  assert.match(slowHome.done, /^Homed: sent, still running on the printer$/);
  assert.match(slowHome.note, /printer_status in a bit/);
  const lastSent = async () => (await tool(client, 'printer_status', { printer: 'My U1' })).sent.at(-1);
  assert.equal((await lastSent()).result, 'running', 'status says it is still running');
  u1.slow.gcodeMs = 0;
  await until('status to say the home finished', async () => (await lastSent()).result === 'done');
  assert.equal((await lastSent()).command, 'home');
  assert.ok(u1.scripts.includes('G28'));
  assert.match((await control('unload_filament', { head: 2 })).done, /Unloading T2/);
  assert.ok(u1.scripts.some((x) => /FEED_AUTO .*UNLOAD=1/.test(x)));
  assert.match((await control('set_head_filament', { head: 4, material: 'PETG', colour: '#112233' })).done, /T4: PETG/);
  assert.ok(u1.scripts.some((x) => /SET_PRINT_FILAMENT_CONFIG CONFIG_EXTRUDER=3 FILAMENT_TYPE='PETG'.*112233FF/.test(x)));
  assert.equal(prompts.length, asked + 5, 'asked for heat (twice), home (twice) and unload; not for off or setting a type');

  // A file already on the printer prints after a yes.
  const { files } = await tool(client, 'printer_files', { printer: 'My U1' });
  assert.ok(files.some((f) => f.file === 'calibration_cube.gcode'), JSON.stringify(files));
  assert.equal((await control('print_file', { file: 'calibration_cube.gcode' })).done, 'Printing calibration_cube.gcode');
  await seen('printing');
  assert.match(prompts.at(-1), /Start printing calibration_cube\.gcode on My U1\?/);
  assert.match((await control('home')).error, /is printing/, 'no moving while it prints');
  answer = 'accept';
  await control('stop');
});

test('an app that can\'t ask on screen asks in the chat: only a fresh code for the same action starts it', async () => {
  const file = join(dir, 'cube.gcode');
  writeFileSync(file, '; filament_type = PLA\nG28\nM84\n');
  const other = join(dir, 'other.gcode');
  writeFileSync(other, '; filament_type = PLA\nG28\nM84\n');
  const send = (args) => tool(plain, 'send_to_printer', { printer: 'Voron', print: true, ...args });
  const codeIn = (r) => (/^\d{6}$/.test(r.confirm ?? '') ? r.confirm : undefined);

  const first = await send({ file });
  assert.equal(first.error, undefined, 'not shown as a failure');
  assert.match(first.askThePerson, /^Start printing cube\.gcode on Voron\?/);
  assert.match(first.note, /Nothing was done yet/);
  const code = codeIn(first);
  assert.ok(code, first.error);
  assert.equal(voron.files.has('cube.gcode'), false, 'nothing was sent');

  assert.ok(codeIn(await send({ file, confirm: '000000' })), 'a made-up code only asks again');
  assert.ok(codeIn(await send({ file: other, confirm: code })), 'a code is only good for the action it was given for');
  assert.equal(voron.state.print_stats.state, 'standby');
  assert.equal(voron.files.has('other.gcode'), false);

  const again = await send({ file });
  const yes = codeIn(again);
  const r = await send({ file, confirm: yes });
  assert.equal(r.started, true, JSON.stringify(r));
  await until('the add-on to see the Voron printing', async () => (await tool(plain, 'printer_status', { printer: 'Voron' })).state === 'printing');

  // Each code works once; stopping asks the same way.
  const stop = (confirm) => tool(plain, 'printer_control', { printer: 'Voron', action: 'stop', confirm });
  const used = await stop(yes);
  assert.ok(codeIn(used), JSON.stringify(used));
  const stopCode = codeIn(await stop());
  assert.equal(voron.state.print_stats.state, 'printing');
  const stopped = await stop(stopCode);
  assert.equal(stopped.error, undefined, JSON.stringify(stopped));
  await until('the Voron to stop', () => voron.state.print_stats.state !== 'printing');
});

test('choose_presets fromPrinter syncs every slot from the printer\'s loaded filaments, like Sync filaments', async () => {
  // replace: the slots become the loaded heads, head by head, with the printer's own preset.
  const r = await tool(client, 'choose_presets', { fromPrinter: 'My U1', syncMode: 'replace' });
  assert.equal(r.printer, 'Snapmaker U1 (0.4 nozzle)', JSON.stringify(r));
  assert.equal(r.synced.mode, 'replace');
  // Every loaded head, in order, with the preset printer_status names for it (earlier tests may have set T4).
  const status = await tool(client, 'printer_status', { printer: 'My U1' });
  const loaded = status.filaments.filter((f) => f.preset);
  assert.deepEqual(r.filaments.map((f) => [f.name, f.colour]), loaded.map((f) => [f.preset, f.colour.toUpperCase()]));
  assert.deepEqual(r.filaments.slice(0, 3).map((f) => f.name), ['Snapmaker PLA Matte @U1 0.4 nozzle', 'Generic PETG @U1 0.4 nozzle', 'Generic PLA @U1 0.4 nozzle']);
  assert.deepEqual(r.synced.slots.map((s) => s.head), loaded.map((f) => f.slot));
  // A model open (the default is match): each slot keeps its place and takes the closest loaded filament of its material.
  await tool(client, 'open_model', { path: resolve(fixtures, 'tetrahedron.stl') });
  await tool(client, 'choose_presets', { filaments: ['Generic PETG @U1 0.4 nozzle'], colours: ['#FF0000'] });
  const m = await tool(client, 'choose_presets', { fromPrinter: 'My U1' });
  assert.equal(m.synced.mode, 'match');
  assert.deepEqual(m.filaments.map((f) => [f.name, f.colour]), [['Generic PETG @U1 0.4 nozzle', '#E72F1D']]);
  assert.match((await tool(client, 'choose_presets', { fromPrinter: 'My U1', filaments: ['Generic PLA'] })).error, /not both/);
});
