// Testy protokolu váhy proti simulátoru:  node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Vaha = require('../vaha.js');
const { FakeScale, encode } = require('./sim-sbf70.js');

const now = () => Math.floor(Date.now() / 1000);
const DAN = { uid: '0000000000000065', name: 'DAN', birth: '1994-03-15', height: 182, male: true, activity: 4 };

function ui(extra) {
  const log = { status: [], live: [], stepOn: 0, chosen: null };
  return Object.assign({
    status: (t) => log.status.push(t),
    stepOn: () => log.stepOn++,
    live: (kg, st) => log.live.push([kg, st]),
    _log: log
  }, extra || {});
}

test('parseMeasurement: 22 bajtů → hodnoty', () => {
  const m = Vaha.parseMeasurement(encode({ ts: 1766400000, weight: 82.35, imp: 480, fat: 14.2, water: 58.1, muscle: 41.0, bone: 3.4 }));
  assert.deepStrictEqual(m, { ts: 1766400000, weight: 82.35, impedance: 480, fat: 14.2, water: 58.1, muscle: 41, bone: 3.4 });
});

test('parseMeasurement: horní bit času se maskuje, nulový tuk = null', () => {
  const b = encode({ ts: 1766400000, weight: 80, fat: 0, water: 0, muscle: 0, bone: 0 });
  b[0] |= 0x80;
  const m = Vaha.parseMeasurement(b);
  assert.strictEqual(m.ts, 1766400000);
  assert.strictEqual(m.fat, null);
  assert.strictEqual(m.bone, null);
});

test('nameBytes: diakritika pryč, 3 znaky, doplnění nulou', () => {
  assert.deepStrictEqual(Vaha.nameBytes('Daniel'), [68, 65, 78]);
  assert.deepStrictEqual(Vaha.nameBytes('Jó'), [74, 79, 0]);
});

test('start bajt: Sanitas E7, Beurer BF700 F7', () => {
  assert.strictEqual(Vaha.startByteFor('SANITAS SBF70'), 0xe7);
  assert.strictEqual(Vaha.startByteFor('BEURER BF700'), 0xf7);
});

test('známý uživatel + dnešní měření v paměti → bez živého vážení, paměť smazána', async () => {
  const t = now();
  const sc = new FakeScale({ users: [DAN], saved: { [DAN.uid]: [
    { ts: t - 86400 * 2, weight: 83.1, imp: 470, fat: 15.0, water: 57.5, muscle: 40.6, bone: 3.4 },
    { ts: t - 60, weight: 82.4, imp: 475, fat: 14.6, water: 57.9, muscle: 40.8, bone: 3.4 }
  ] } });
  const u = ui();
  const r = await Vaha.connect({ device: sc.device, uid: DAN.uid, ui: u });
  assert.strictEqual(r.user.uid, DAN.uid);
  assert.strictEqual(r.saved.length, 2);
  assert.strictEqual(r.saved[1].weight, 82.4);
  assert.strictEqual(r.saved[1].fat, 14.6);
  assert.strictEqual(r.live, null);
  assert.strictEqual(u._log.stepOn, 0);
  assert.strictEqual(sc.saved[DAN.uid], undefined, 'uložená měření ve váze smazána');
  assert.ok(Math.abs(sc.clock - t) < 5, 'hodiny váhy nastavené');
  assert.strictEqual(sc.connected, false, 'odpojeno');
});

test('známý uživatel, prázdná paměť → živé měření', async () => {
  const sc = new FakeScale({ users: [DAN], live: { weight: 81.9, imp: 490, fat: 13.9, water: 58.4, muscle: 41.2, bone: 3.5 } });
  const u = ui();
  const r = await Vaha.connect({ device: sc.device, uid: DAN.uid, ui: u });
  assert.strictEqual(u._log.stepOn, 1);
  assert.ok(u._log.live.length >= 2, 'průběžná váha');
  assert.strictEqual(u._log.live[u._log.live.length - 1][1], true, 'poslední je ustálená');
  assert.strictEqual(r.live.weight, 81.9);
  assert.strictEqual(r.live.muscle, 41.2);
  assert.ok(Math.abs(r.live.ts - now()) < 5);
});

test('bez uložené volby: shoda jména + roku → vybere sám, bez dotazu', async () => {
  const sc = new FakeScale({ users: [{ uid: 'a1b2c3d4e5f60718', name: 'JAN', birth: '1990-01-01' }, DAN] });
  let asked = 0;
  const r = await Vaha.connect({ device: sc.device, profile: { name: 'Dan', birth: '1994-03-15', height: 182, male: true, activity: 4 },
    ui: ui({ chooseUser: () => { asked++; return { uid: DAN.uid }; } }) });
  assert.strictEqual(asked, 0);
  assert.strictEqual(r.user.uid, DAN.uid);
});

test('nový uživatel: založí se se správnými bajty, váha v lb se přepne na kg, pak živé měření', async () => {
  const sc = new FakeScale({ unit: 2, users: [{ uid: 'a1b2c3d4e5f60718', name: 'JAN', birth: '1990-01-01' }] });
  let shown = null;
  const r = await Vaha.connect({ device: sc.device, profile: { name: 'Daniel', birth: '1994-03-15', height: 182, male: true, activity: 4 },
    ui: ui({ chooseUser: (users, max) => { shown = { users, max }; return { create: true }; } }) });
  assert.strictEqual(shown.users.length, 1);
  assert.strictEqual(shown.users[0].name, 'JAN');
  assert.strictEqual(shown.users[0].year, 1990);
  assert.strictEqual(sc.unit, 1, 'jednotka přepnuta na kg');
  assert.strictEqual(r.created, true);
  const added = sc.users[1];
  assert.deepStrictEqual(added, { uid: '0000000000000065', name: 'DAN', birth: '1994-03-15', height: 182, male: true, activity: 4 });
  assert.ok(r.live && r.live.weight === 82.35, 'referenční měření proběhlo');
});

test('váha mlčí → srozumitelná chyba timeout', async () => {
  const sc = new FakeScale({ silent: true, users: [DAN] });
  await assert.rejects(Vaha.connect({ device: sc.device, uid: DAN.uid, ui: ui() }), (e) => {
    assert.strictEqual(e.code, 'timeout');
    assert.match(Vaha.explain(e), /Probuď/);
    return true;
  });
});

test('váha se odpojí uprostřed čekání → chyba disconnected, ne viset', async () => {
  const sc = new FakeScale({ users: [DAN], liveSteps: [] });
  sc._write = (function (orig) { return function (b) { if (b[1] === 0x40) { setTimeout(() => sc.dropConnection(), 10); return Promise.resolve(); } return orig.call(sc, b); }; })(sc._write);
  await assert.rejects(Vaha.connect({ device: sc.device, uid: DAN.uid, ui: ui() }), (e) => e.code === 'disconnected');
});

test('zrušení během výběru uživatele', async () => {
  const sc = new FakeScale({ users: [] });
  const p = Vaha.connect({ device: sc.device, ui: ui({ chooseUser: () => new Promise((res) => setTimeout(() => { Vaha.cancel(); res({ create: true }); }, 20)) }) });
  await assert.rejects(p, (e) => e.code === 'cancel');
});

test('keepMemory: měření se přečtou, ale z váhy se nic nemaže', async () => {
  const t = now();
  const sc = new FakeScale({ users: [DAN], saved: { [DAN.uid]: [{ ts: t - 86400, weight: 82.4, fat: 14.6 }] } });
  const r = await Vaha.connect({ device: sc.device, uid: DAN.uid, keepMemory: true, ui: ui() });
  assert.strictEqual(r.saved.length, 1);
  assert.ok(r.live);
  assert.strictEqual(sc.saved[DAN.uid].length, 1);
  assert.ok(!sc.writes.some((b) => b[0] === 0xe7 && b[1] === 0x43), 'příkaz ke smazání neodešel');
});
