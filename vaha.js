/* ════════ Váha Sanitas SBF 70 přes Bluetooth (Web Bluetooth) ════════
   Stejný protokol mají Beurer BF700/BF710/BF800 a SilverCrest SBF75.
   Popis protokolu: openScale wiki „Beurer Sanitas"
   https://github.com/oliexdev/openScale/wiki/Beurer-Sanitas
   (vlastní implementace podle popisu, kód openScale není převzatý).

   Rámec = <start bajt> <příkaz> <data>. Sanitas používá start bajt 0xE7,
   Beurer BF700/800 0xF7. Vše jde přes jednu charakteristiku 0xFFE1
   (zápis i notifikace) ve službě 0xFFE0. */
(function (root) {
  'use strict';

  var SERVICE = 0xffe0, CHAR = 0xffe1;
  var ACK = 0xf0, APP_ACK = 0xf1;
  var C = {
    USER_ADD: 0x31, USER_LIST: 0x33, USER_INFO: 0x34,
    MEASURE: 0x40, GET_SAVED: 0x41, SAVED_PART: 0x42, DEL_SAVED: 0x43,
    SET_UNIT: 0x4d, STATUS: 0x4f, LIVE_WEIGHT: 0x58, MEAS_PART: 0x59
  };
  var T_ACK = 6000;        // odpověď váhy na příkaz
  var T_STEP_ON = 120000;  // čekání, až si člověk stoupne a měření doběhne

  /* ── bajty ── */
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function be32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
  function hex(b, o, n) {
    var s = '';
    for (var i = o || 0; i < (n == null ? b.length : (o || 0) + n); i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }
  function uidBytes(uidHex) {
    var out = [];
    for (var i = 0; i < 16; i += 2) out.push(parseInt(uidHex.substr(i, 2), 16) || 0);
    return out;
  }
  function uidHexOf(n) { // malé číslo → 8 bajtů hex
    var s = n.toString(16);
    while (s.length < 16) s = '0' + s;
    return s;
  }
  function ascii(b, o, n) {
    var s = '';
    for (var i = o; i < o + n; i++) { if (!b[i]) break; s += String.fromCharCode(b[i]); }
    return s;
  }
  // Jméno ve váze: 3 znaky A–Z a 0–9 (bez diakritiky), doplněné nulami.
  function nameBytes(name) {
    var s = String(name || '').normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3);
    var out = [];
    for (var i = 0; i < 3; i++) out.push(i < s.length ? s.charCodeAt(i) : 0);
    return out;
  }
  function cleanName(name) { return String(name || '').normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3); }

  /* ── měření: 22 bajtů ── */
  function parseMeasurement(b) {
    var r1 = function (v) { return Math.round(v * 10) / 10; };
    var w = u16(b, 4) * 50 / 1000;               // po 50 g
    var fat = u16(b, 8) / 10, water = u16(b, 10) / 10, muscle = u16(b, 12) / 10;
    var bone = u16(b, 14) * 50 / 1000;
    return {
      ts: u32(b, 0) & 0x7fffffff,                // některé firmwary nastavují nejvyšší bit
      weight: Math.round(w * 100) / 100,
      impedance: u16(b, 6) || null,
      fat: fat > 0 ? r1(fat) : null,             // 0 = nezměřeno (ponožky, mokrá chodidla)
      water: water > 0 ? r1(water) : null,
      muscle: muscle > 0 ? r1(muscle) : null,
      bone: bone > 0 ? r1(bone) : null
    };
  }
  // Nesmyslný čas (váha bez nastavených hodin) → teď.
  function fixTs(ts, nowSec) {
    nowSec = nowSec || Math.floor(Date.now() / 1000);
    return ts < 1704067200 || ts > nowSec + 86400 ? nowSec : ts;
  }

  function startByteFor(name) {
    var n = String(name || '').toLowerCase();
    return /bf-700|beurer bf700|bf-800|beurer bf800|libra/.test(n) ? 0xf7 : 0xe7;
  }

  function VahaError(code, detail) {
    this.name = 'VahaError'; this.code = code; this.detail = detail;
    this.message = code + (detail != null ? ' (' + detail + ')' : '');
  }
  VahaError.prototype = Object.create(Error.prototype);

  /* ── spojení: fronta příchozích rámců + sériové zápisy ── */
  function Link(chr, log) {
    this.chr = chr; this.queue = []; this.waiters = []; this.chain = Promise.resolve();
    this.log = log || function () {}; this.dead = null;
  }
  Link.prototype.push = function (bytes) {
    this.log('← ' + hex(bytes));
    for (var i = 0; i < this.waiters.length; i++) {
      var w = this.waiters[i];
      if (w.pred(bytes)) { this.waiters.splice(i, 1); clearTimeout(w.t); w.resolve(bytes); return; }
    }
    this.queue.push(bytes);
  };
  Link.prototype.waitFor = function (pred, ms, what) {
    if (this.dead) return Promise.reject(this.dead);
    for (var i = 0; i < this.queue.length; i++) {
      if (pred(this.queue[i])) return Promise.resolve(this.queue.splice(i, 1)[0]);
    }
    var self = this;
    return new Promise(function (resolve, reject) {
      var w = { pred: pred, resolve: resolve, reject: reject };
      w.t = setTimeout(function () {
        var k = self.waiters.indexOf(w);
        if (k >= 0) self.waiters.splice(k, 1);
        reject(new VahaError('timeout', what));
      }, ms);
      self.waiters.push(w);
    });
  };
  Link.prototype.fail = function (err) {
    if (this.dead) return;
    this.dead = err;
    var ws = this.waiters; this.waiters = [];
    ws.forEach(function (w) { clearTimeout(w.t); w.reject(err); });
  };
  Link.prototype.write = function (arr) {
    var self = this;
    var p = this.chain.catch(function () {}).then(function () {
      if (self.dead) throw self.dead;
      self.log('→ ' + hex(arr));
      var data = new Uint8Array(arr), c = self.chr;
      return c.writeValueWithResponse ? c.writeValueWithResponse(data) : c.writeValue(data);
    });
    this.chain = p;
    return p;
  };

  /* ── výběr zařízení ── */
  function requestScale(all) {
    if (!root.navigator || !root.navigator.bluetooth) return Promise.reject(new VahaError('nobt'));
    var opts = all
      ? { acceptAllDevices: true, optionalServices: [SERVICE] }
      : {
        filters: [{ namePrefix: 'SANITAS' }, { namePrefix: 'Sanitas' }, { namePrefix: 'SBF' },
          { namePrefix: 'BEURER' }, { namePrefix: 'BF' }, { services: [SERVICE] }],
        optionalServices: [SERVICE]
      };
    return root.navigator.bluetooth.requestDevice(opts);
  }

  var current = null; // běžící sezení (kvůli zrušení)

  /* Celý průběh: připojit → nastavit čas → najít uživatele → stáhnout uložená
     měření → případně živé měření.
     opts: { uid, profile {name, birth 'RRRR-MM-DD', height, male, activity 1–5},
             all, keepMemory (nic z váhy nemazat), device (jen testy), ui: { status, chooseUser, stepOn, live, log } }
     Vrací { user, created, saved[], live, battery }. */
  function connect(opts) {
    opts = opts || {};
    var ui = opts.ui || {};
    var devP = opts.device ? Promise.resolve(opts.device) : requestScale(opts.all); // musí běžet hned v kliknutí
    var sess = { cancelled: false, dev: null, link: null };
    current = sess;
    var p = devP.then(function (dev) {
      sess.dev = dev;
      if (sess.cancelled) throw new VahaError('cancel');
      return run(dev, opts, ui, sess);
    });
    return p.then(function (r) { cleanup(sess); return r; }, function (e) { cleanup(sess); throw e; });
  }
  function cleanup(sess) {
    if (current === sess) current = null;
    try { if (sess.dev && sess.dev.gatt && sess.dev.gatt.connected) sess.dev.gatt.disconnect(); } catch (e) { /* nic */ }
  }
  function cancel() {
    var s = current;
    if (!s) return;
    s.cancelled = true;
    if (s.link) s.link.fail(new VahaError('cancel'));
    cleanup(s);
  }

  function run(dev, opts, ui, sess) {
    var say = ui.status || function () {};
    var link, sb, hi, battery = null, users = [], max = 8, user = null, created = false;
    var saved = [], live = null;
    function isAck(cmd) { return function (f) { return f[0] === sb && f[1] === ACK && f[2] === cmd; }; }
    function isCmd(cmd) { return function (f) { return f[0] === sb && f[1] === cmd; }; }
    function ackPart(f) { return link.write([sb, APP_ACK, f[1], f[2], f[3]]); }

    say('Připojuji se k váze…');
    return dev.gatt.connect().then(function (server) {
      return server.getPrimaryService(SERVICE);
    }).then(function (svc) {
      return svc.getCharacteristic(CHAR);
    }).then(function (chr) {
      link = new Link(chr, ui.log);
      sess.link = link;
      if (sess.cancelled) throw new VahaError('cancel');
      chr.addEventListener('characteristicvaluechanged', function (e) {
        var v = e.target.value;
        link.push(Array.prototype.slice.call(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
      });
      if (dev.addEventListener) dev.addEventListener('gattserverdisconnected', function () { link.fail(new VahaError('disconnected')); });
      return chr.startNotifications();
    }).then(function () {
      sb = startByteFor(dev.name); hi = sb & 0xf0;
      say('Domlouvám se s váhou…');
      return link.write([hi | 0x6, 0x01]);
    }).then(function () {
      return link.waitFor(function (f) { return f[0] === (hi | 0x6); }, T_ACK, 'init');
    }).then(function () {
      // nastavit hodiny váhy (unixový čas), váha nepotvrzuje
      return link.write([hi | 0x9].concat(be32(Math.floor(Date.now() / 1000))));
    }).then(function () {
      return link.write([sb, C.STATUS, 0, 0, 0, 0, 0, 0, 0, 0]);
    }).then(function () {
      return link.waitFor(isAck(C.STATUS), T_ACK, 'status');
    }).then(function (st) {
      battery = st[4];
      if (st[7] !== 1) { // jednotka není kg → přepnout
        return link.write([sb, C.SET_UNIT, 1]).then(function () { return link.waitFor(isAck(C.SET_UNIT), T_ACK, 'unit'); });
      }
    }).then(function () {
      say('Čtu uživatele ve váze…');
      return link.write([sb, C.USER_LIST]);
    }).then(function () {
      return link.waitFor(isAck(C.USER_LIST), T_ACK, 'users');
    }).then(function (la) {
      var count = la[4] || 0;
      if (la[5]) max = la[5];
      function next(i) {
        if (i >= count) return;
        return link.waitFor(isCmd(C.USER_INFO), T_ACK, 'user').then(function (f) {
          users.push({ uid: hex(f, 4, 8), name: ascii(f, 12, 3), year: 1900 + f[15] });
          return ackPart(f).then(function () { if (f[3] < f[2]) return next(i + 1); });
        });
      }
      return next(0);
    }).then(function () {
      var prof = opts.profile;
      if (opts.uid) user = users.filter(function (u) { return u.uid === opts.uid; })[0] || null;
      // stejná 3 písmena + rok narození = to jsem já (jako openScale)
      if (!user && prof && prof.name && prof.birth) {
        var nm = cleanName(prof.name), yr = +String(prof.birth).slice(0, 4);
        var hit = users.filter(function (u) { return u.name === nm && u.year === yr; });
        if (hit.length === 1) user = hit[0];
      }
      if (user) return;
      if (!ui.chooseUser) throw new VahaError('nouser');
      // jen rychlá volba jedním klepnutím – váha mezitím nesmí usnout
      return Promise.resolve(ui.chooseUser(users, max)).then(function (ch) {
        if (sess.cancelled || !ch) throw new VahaError('cancel');
        if (ch.uid) {
          user = users.filter(function (u) { return u.uid === ch.uid; })[0];
          if (!user) throw new VahaError('nouser');
          return;
        }
        if (users.length >= max) throw new VahaError('add', 1);
        return addUser(prof);
      });
    }).then(function () {
      say('Stahuji měření z paměti váhy…');
      return fetchSaved();
    }).then(function () {
      var today = isoLocal(Math.floor(Date.now() / 1000));
      var hasToday = saved.some(function (m) { return isoLocal(fixTs(m.ts)) === today; });
      if (hasToday && !created) return;
      return liveMeasure();
    }).then(function () {
      return { user: user, created: created, saved: saved, live: live, battery: battery };
    });

    function addUser(p) {
      if (!p) throw new VahaError('nouser');
      var taken = {};
      users.forEach(function (u) { taken[u.uid] = 1; });
      var n = 101;
      while (taken[uidHexOf(n)]) n++;
      var uid = uidHexOf(n);
      var d = String(p.birth).split('-');
      var frame = [sb, C.USER_ADD].concat(uidBytes(uid), nameBytes(p.name),
        [(+d[0]) - 1900, (+d[1]) - 1, +d[2], +p.height, (p.male ? 0x80 : 0) | (+p.activity || 3)]);
      say('Zakládám tě ve váze…');
      return link.write(frame).then(function () {
        return link.waitFor(isAck(C.USER_ADD), T_ACK, 'add');
      }).then(function (a) {
        if (a[3] !== 0) throw new VahaError('add', a[3]); // 1 plno, 2 uid obsazené, 3 jméno obsazené
        user = { uid: uid, name: cleanName(p.name), year: +d[0] };
        created = true;
      });
    }

    function fetchSaved() {
      var uid = uidBytes(user.uid);
      return link.write([sb, C.GET_SAVED].concat(uid)).then(function () {
        return link.waitFor(isAck(C.GET_SAVED), T_ACK, 'saved');
      }).then(function (a) {
        var parts = a[3] || 0, buf = null;
        if (!parts) return;
        function next() {
          return link.waitFor(isCmd(C.SAVED_PART), T_ACK, 'savedPart').then(function (g) {
            var cur = g[3], body = g.slice(4, 15);
            return ackPart(g).then(function () {
              if (cur % 2 === 1) buf = body;
              else if (buf) { saved.push(parseMeasurement(buf.concat(body))); buf = null; }
              if (cur < g[2]) return next();
            });
          });
        }
        return next().catch(function (e) {
          if (e && e.code === 'timeout') return; // co přišlo, to máme
          throw e;
        }).then(function () {
          if (!saved.length || opts.keepMemory) return;
          return link.write([sb, C.DEL_SAVED].concat(uid)).then(function () {
            return link.waitFor(isAck(C.DEL_SAVED), T_ACK, 'del').catch(function () {});
          });
        });
      });
    }

    function liveMeasure() {
      var uid = uidBytes(user.uid), buf = [];
      return link.write([sb, C.MEASURE].concat(uid)).then(function () {
        return link.waitFor(isAck(C.MEASURE), T_ACK, 'measure');
      }).then(function (a) {
        if (a[3] !== 0) throw new VahaError('measure', a[3]);
        if (ui.stepOn) ui.stepOn();
        function next() {
          return link.waitFor(function (f) {
            return f[0] === sb && (f[1] === C.LIVE_WEIGHT || f[1] === C.MEAS_PART);
          }, T_STEP_ON, 'live').then(function (f) {
            if (f[1] === C.LIVE_WEIGHT) {
              if (ui.live) ui.live(u16(f, 3) * 50 / 1000, f[2] === 0);
              return next();
            }
            return ackPart(f).then(function () {
              if (f[3] === 1) buf = []; // 1. část nese jen ID uživatele
              else buf = buf.concat(f.slice(4, 15));
              if (f[3] < f[2]) return next();
            });
          });
        }
        return next();
      }).then(function () {
        if (buf.length < 22) throw new VahaError('short', buf.length);
        live = parseMeasurement(buf);
        if (opts.keepMemory) return;
        // váha si živé měření uložila i do paměti → smazat, ať nepřijde podruhé
        return link.write([sb, C.DEL_SAVED].concat(uid)).then(function () {
          return link.waitFor(isAck(C.DEL_SAVED), T_ACK, 'del').catch(function () {});
        });
      });
    }
  }

  function isoLocal(ts) {
    var d = new Date(ts * 1000);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // Srozumitelná chybová hláška pro uživatele.
  function explain(e) {
    var c = e && (e.code || e.name);
    if (c === 'nobt') return 'Tenhle prohlížeč neumí Bluetooth.';
    if (c === 'NotFoundError') return 'Váha se v seznamu nenašla. Probuď ji klepnutím nohou a zkus to znovu.';
    if (c === 'NetworkError' || c === 'disconnected') return 'Váha se odpojila (nejspíš usnula). Probuď ji klepnutím nohou a zkus to znovu.';
    if (c === 'SecurityError') return 'Prohlížeč Bluetooth zakázal. Stránka musí běžet přes https.';
    if (c === 'timeout') {
      if (e.detail === 'live') return 'Měření nedoběhlo. Stoupni si bosý a se suchými chodidly na kovové plošky a chvíli stůj.';
      return 'Váha neodpověděla. Probuď ji klepnutím nohou a zkus to znovu.';
    }
    if (c === 'add') {
      if (e.detail === 1) return 'Ve váze je plno uživatelů (max. 8). Smaž někoho v původní aplikaci nebo váhu resetuj tlačítkem Reset na spodku.';
      if (e.detail === 3) return 'Tohle jméno už ve váze je. Zvol jiná 3 písmena.';
      return 'Váha uživatele nepřijala (kód ' + e.detail + ').';
    }
    if (c === 'nouser') return 'Uživatel ve váze nenalezen.';
    if (c === 'cancel') return 'Zrušeno.';
    return 'Něco se nepovedlo: ' + (e && e.message ? e.message : e);
  }

  var api = {
    SERVICE: SERVICE, CHAR: CHAR,
    connect: connect, cancel: cancel, explain: explain,
    supported: function () { return !!(root.navigator && root.navigator.bluetooth); },
    parseMeasurement: parseMeasurement, fixTs: fixTs, isoLocal: isoLocal,
    nameBytes: nameBytes, cleanName: cleanName, startByteFor: startByteFor, VahaError: VahaError
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Vaha = api;
})(typeof window !== 'undefined' ? window : globalThis);
