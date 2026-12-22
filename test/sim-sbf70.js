/* Simulátor váhy Sanitas SBF 70 pro testy (Node i prohlížeč).
   Chová se jako GATT zařízení pro Web Bluetooth: služba 0xFFE0, charakteristika 0xFFE1.
   opts: { name, unit (1 kg / 2 lb), users: [{uid, name, birth, height, male, activity}],
           saved: { uid: [meas] }, live: meas, liveSteps, silent, battery } */
(function (root) {
  'use strict';
  var SB = 0xe7;

  function be16(n) { return [(n >> 8) & 255, n & 255]; }
  function be32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
  function uidBytes(h) { var o = []; for (var i = 0; i < 16; i += 2) o.push(parseInt(h.substr(i, 2), 16)); return o; }
  function hexOf(b) { return b.map(function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join(''); }
  // meas: { ts, weight kg, imp, fat %, water %, muscle %, bone kg } → 22 bajtů
  function encode(m) {
    return be32(m.ts).concat(be16(Math.round(m.weight * 20)), be16(m.imp || 0), be16(Math.round((m.fat || 0) * 10)),
      be16(Math.round((m.water || 0) * 10)), be16(Math.round((m.muscle || 0) * 10)), be16(Math.round((m.bone || 0) * 20)),
      be16(1900), be16(2900), be16(245));
  }

  function FakeScale(opts) {
    opts = opts || {};
    var self = this;
    this.name = opts.name || 'SANITAS SBF70';
    this.unit = opts.unit || 1;
    this.users = (opts.users || []).map(function (u) { return Object.assign({}, u); });
    this.saved = opts.saved || {};
    this.liveMeas = opts.live || null;
    this.liveSteps = opts.liveSteps || [70.2, 81.4, 82.35];
    this.silent = !!opts.silent;
    this.battery = opts.battery == null ? 80 : opts.battery;
    this.clock = 0;
    this.writes = [];
    this.listeners = [];
    this.devListeners = [];
    this.pending = null; // čeká se na ack od aplikace: {cmd, frames, i}
    this.connected = false;

    var chr = {
      properties: { write: true, notify: true },
      startNotifications: function () { return Promise.resolve(chr); },
      addEventListener: function (t, fn) { if (t === 'characteristicvaluechanged') self.listeners.push(fn); },
      writeValueWithResponse: function (data) { return self._write(Array.prototype.slice.call(data)); }
    };
    var svc = { getCharacteristic: function (u) { return u === 0xffe1 ? Promise.resolve(chr) : Promise.reject(new Error('no char')); } };
    var server = { getPrimaryService: function (u) { return u === 0xffe0 ? Promise.resolve(svc) : Promise.reject(new Error('no svc')); } };
    this.device = {
      name: this.name,
      gatt: {
        get connected() { return self.connected; },
        connect: function () { self.connected = true; return Promise.resolve(server); },
        disconnect: function () { self.connected = false; }
      },
      addEventListener: function (t, fn) { if (t === 'gattserverdisconnected') self.devListeners.push(fn); }
    };
  }
  FakeScale.prototype.emit = function (bytes) {
    if (this.silent || !this.connected) return;
    var self = this;
    setTimeout(function () {
      var u8 = new Uint8Array(bytes);
      var ev = { target: { value: new DataView(u8.buffer) } };
      self.listeners.forEach(function (fn) { fn(ev); });
    }, 3);
  };
  FakeScale.prototype.sendSeq = function (cmd, frames) {
    this.pending = { cmd: cmd, frames: frames, i: 0 };
    this.emit(frames[0]);
  };
  FakeScale.prototype.dropConnection = function () {
    this.connected = false;
    this.devListeners.forEach(function (fn) { fn({}); });
  };
  FakeScale.prototype._write = function (b) {
    this.writes.push(b);
    var self = this;
    if (b[0] === 0xe6) { this.emit([0xe6, 0x00, 0x20]); return Promise.resolve(); }
    if (b[0] === 0xe9) { this.clock = ((b[1] << 24) >>> 0) + (b[2] << 16) + (b[3] << 8) + b[4]; return Promise.resolve(); }
    if (b[0] !== SB) return Promise.resolve();
    var cmd = b[1];
    if (cmd === 0xf1) { // ack od aplikace → další díl sekvence
      var p = this.pending;
      if (p && b[2] === p.cmd) {
        p.i++;
        if (p.i < p.frames.length) this.emit(p.frames[p.i]);
        else this.pending = null;
      }
      return Promise.resolve();
    }
    if (cmd === 0x4f) {
      this.emit([SB, 0xf0, 0x4f, 0x00, this.battery, 0x10, 0x10, this.unit, this.users.length ? 0 : 1, 0, 0, 0x21]);
    } else if (cmd === 0x4d) {
      this.unit = b[2]; this.emit([SB, 0xf0, 0x4d, 0x00]);
    } else if (cmd === 0x33) {
      var n = this.users.length;
      this.emit([SB, 0xf0, 0x33, n ? 0x00 : 0x01, n, 8]);
      if (n) {
        var frames = this.users.map(function (u, i) {
          var nm = u.name.split('').map(function (c) { return c.charCodeAt(0); });
          while (nm.length < 3) nm.push(0);
          return [SB, 0x34, n, i + 1].concat(uidBytes(u.uid), nm, [+u.birth.slice(0, 4) - 1900]);
        });
        setTimeout(function () { self.sendSeq(0x34, frames); }, 5);
      }
    } else if (cmd === 0x31) {
      var uid = hexOf(b.slice(2, 10));
      var name = String.fromCharCode.apply(null, b.slice(10, 13).filter(Boolean));
      if (this.users.length >= 8) { this.emit([SB, 0xf0, 0x31, 0x01]); return Promise.resolve(); }
      if (this.users.some(function (u) { return u.name === name; })) { this.emit([SB, 0xf0, 0x31, 0x03]); return Promise.resolve(); }
      this.users.push({ uid: uid, name: name, birth: (1900 + b[13]) + '-' + String(b[14] + 1).padStart(2, '0') + '-' + String(b[15]).padStart(2, '0'),
        height: b[16], male: !!(b[17] & 0x80), activity: b[17] & 0x0f });
      this.emit([SB, 0xf0, 0x31, 0x00]);
    } else if (cmd === 0x41) {
      var list = this.saved[hexOf(b.slice(2, 10))] || [];
      var parts = list.length * 2;
      this.emit([SB, 0xf0, 0x41, parts, 0x00]);
      if (parts) {
        var fr = [];
        list.forEach(function (m, i) {
          var e = encode(m);
          fr.push([SB, 0x42, parts, i * 2 + 1].concat(e.slice(0, 11)));
          fr.push([SB, 0x42, parts, i * 2 + 2].concat(e.slice(11, 22)));
        });
        setTimeout(function () { self.sendSeq(0x42, fr); }, 5);
      }
    } else if (cmd === 0x43) {
      delete this.saved[hexOf(b.slice(2, 10))];
      this.emit([SB, 0xf0, 0x43, 0x00]);
    } else if (cmd === 0x40) {
      var u = b.slice(2, 10);
      this.emit([SB, 0xf0, 0x40, 0x00]);
      var m = this.liveMeas || { ts: this.clock, weight: 82.35, imp: 480, fat: 14.2, water: 58.1, muscle: 41.0, bone: 3.4 };
      if (!m.ts) m.ts = this.clock;
      var steps = this.liveSteps;
      steps.forEach(function (kg, i) {
        setTimeout(function () { self.emit([SB, 0x58, i === steps.length - 1 ? 0 : 1].concat(be16(Math.round(kg * 20)))); }, 15 + i * 15);
      });
      var enc = encode(m);
      setTimeout(function () {
        self.sendSeq(0x59, [
          [SB, 0x59, 3, 1, 1].concat(u),
          [SB, 0x59, 3, 2].concat(enc.slice(0, 11)),
          [SB, 0x59, 3, 3].concat(enc.slice(11, 22))
        ]);
      }, 30 + steps.length * 15);
    }
    return Promise.resolve();
  };

  var api = { FakeScale: FakeScale, encode: encode, hexOf: hexOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SimSBF70 = api;
})(typeof window !== 'undefined' ? window : globalThis);
