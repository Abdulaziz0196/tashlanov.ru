/* Yer Tarixi — o'yin iqtisodi (brauzerda ham, Node'da sinash uchun ham ishlaydi) */
(function (root) {
  'use strict';
  var NERA = 22;
  var BLD = [{ c: 0.9, pb: 50, g: 1.15 }, { c: 5, pb: 80, g: 1.18 }, { c: 28, pb: 130, g: 1.22 }];
  var Eco = {
    NERA: NERA,
    S: function (e) { return 25 * Math.pow(3.4, e); },                 // davr masshtabi
    need: function (e) { return Eco.S(e) * ([9, 18, 28][e] || 34); },    // keyingi davrga o'tish uchun umumiy energiya (dastlabki davrlar tezroq)
    bcost: function (e, k, n) { return Eco.S(e) * BLD[k].c * Math.pow(BLD[k].g, n); },
    bprod: function (e, k) { return Eco.S(e) * BLD[k].c / BLD[k].pb; },  // bitta birlikning soniyadagi daromadi
    tapBase: function (e) { return Eco.S(e) / 110; },
    tapMul: function (l) { return 1 + 0.8 * l; },
    tapCost: function (e, l) { return Eco.S(e) * 1.5 * Math.pow(1.8, l); },
    tapValue: function (st) { var e = st.era; return Eco.tapBase(e) * Eco.tapMul(st.tap[e] || 0); },
    base: function (e) { return Eco.S(e) / 400; },                           // Yerning o'z faoliyati: bosmasdan ham sekin o'sadi
    pps: function (st) { var p = Eco.base(st.era); for (var e = 0; e <= st.era; e++) { var b = st.b[e]; if (!b) continue; for (var k = 0; k < 3; k++) p += (b[k] || 0) * Eco.bprod(e, k); } return p; },
    fresh: function () { var b = [], t = []; for (var i = 0; i < NERA; i++) { b.push([0, 0, 0]); t.push(0); } return { v: 1, e: 15, tot: 0, era: 0, tap: t, b: b, t: Date.now(), play: 0, taps: 0, met: 0, seen: [0], snd: 1 }; }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Eco; else root.Eco = Eco;
})(typeof window !== 'undefined' ? window : this);
