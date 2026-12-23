// Spesen einreichen (views/spesen-neu.ejs): Positionen als Kästen mit «Position N» (die Nummer läuft beim Entfernen
// nach), «+ Position hinzufügen» mit sanftem Einblenden und Fokus ins erste Feld, ✕ mit Rückfrage nur bei
// eingegebenen Daten (Portal.bestaetigen) und eine laufende Zeile «Total CHF …». Feldnamen und Reihenfolge bleiben
// unverändert; der Server prüft alles verbindlich (routes/spesen.js). Die Rechenlogik wird in Node getestet:
// test/unit/spesenPositionen.test.js.
(function () {
  'use strict';

  // Gleiches Zahlenformat wie auf dem Server (BETRAG_PATTERN in routes/spesen.js), Eingaben getrimmt.
  var BETRAG = /^\d+([.,]\d{1,2})?$/;

  /** @returns {number|null} Betrag in ganzen Rappen, null bei leerer oder ungültiger Eingabe */
  function rappen(text) {
    var t = String(text).trim();
    return BETRAG.test(t) ? Math.round(Number(t.replace(',', '.')) * 100) : null;
  }

  /** Summe der gültigen Beträge in Rappen; leere und ungültige Eingaben zählen nicht. */
  function summe(betraege) {
    return betraege.reduce(function (s, b) { return s + (rappen(b) || 0); }, 0);
  }

  /** Rappen als «123.45» (immer zwei Nachkommastellen). */
  function formatiere(r) {
    var ganz = Math.floor(r / 100);
    var rest = r % 100;
    return ganz + '.' + (rest < 10 ? '0' : '') + rest;
  }

  /** Enthält die Position irgendeine Eingabe? Dann fragt das ✕ vor dem Entfernen nach. */
  function hatDaten(werte) {
    return !!(String(werte.konto).trim() || String(werte.betrag).trim() || String(werte.datum).trim() ||
      String(werte.zweck).trim() || werte.beleg);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { rappen: rappen, summe: summe, formatiere: formatiere, hatDaten: hatDaten };
    return;
  }

  var container = document.getElementById('positionen-container');
  var hinzufuegenBtn = document.getElementById('zeile-hinzufuegen');
  if (!container) return;

  // Die Konto-Optionen stammen aus dem immer gerenderten <template>, nicht aus einer vorhandenen Zeile: Das Formular
  // kann ohne Positionen neu angezeigt werden (alle entfernt, dann gesendet).
  var kontoOptionenTemplate = document.getElementById('konto-optionen-template');
  var kontoOptionsHtml = kontoOptionenTemplate ? kontoOptionenTemplate.innerHTML : '';
  var grenzeHinweis = document.getElementById('positionen-grenze');
  var maxPositionen = hinzufuegenBtn ? Number(hinzufuegenBtn.dataset.maxPositionen) : 0;
  var maxText = Number(container.dataset.maxText) || 200;
  var totalZeile = document.getElementById('positionen-total');
  var totalWert = document.getElementById('positionen-total-wert');

  function zeilen() { return container.querySelectorAll('.position-zeile'); }

  // Ist die Obergrenze erreicht, wird der Knopf gesperrt und der Grund steht daneben (der Server prüft dieselbe Grenze).
  function grenzePruefen() {
    if (!hinzufuegenBtn || !maxPositionen) return;
    var voll = zeilen().length >= maxPositionen;
    hinzufuegenBtn.disabled = voll;
    if (grenzeHinweis) grenzeHinweis.hidden = !voll;
  }

  function nummerieren() {
    Array.prototype.forEach.call(zeilen(), function (zeile, i) {
      var nr = zeile.querySelector('.position-nr');
      if (nr) nr.textContent = String(i + 1);
      var knopf = zeile.querySelector('.zeile-entfernen');
      if (knopf) knopf.setAttribute('aria-label', 'Position ' + (i + 1) + ' entfernen');
    });
  }

  function totalAktualisieren() {
    if (!totalZeile || !totalWert) return;
    var betraege = Array.prototype.map.call(zeilen(), function (z) { return z.querySelector('[name="posBetrag"]').value; });
    totalWert.textContent = formatiere(summe(betraege));
    totalZeile.hidden = false;
  }

  function aktualisieren() {
    nummerieren();
    grenzePruefen();
    totalAktualisieren();
  }

  function werteVon(zeile) {
    var wert = function (name) { var f = zeile.querySelector('[name="' + name + '"]'); return f ? f.value : ''; };
    var datei = zeile.querySelector('.position-beleg-input');
    return { konto: wert('posKontoId'), betrag: wert('posBetrag'), datum: wert('posAuslageDatum'), zweck: wert('posBeschreibung'), beleg: !!(datei && datei.files && datei.files.length) };
  }

  function entfernen(zeile) {
    zeile.remove();
    aktualisieren();
    if (hinzufuegenBtn && !hinzufuegenBtn.disabled) hinzufuegenBtn.focus();
  }

  // Rückfrage nur bei Daten, im Portal-Dialog (kein window.confirm); ohne Dialog-Skript wird direkt entfernt.
  container.addEventListener('click', function (e) {
    var knopf = e.target.closest ? e.target.closest('.zeile-entfernen') : null;
    if (!knopf || !container.contains(knopf)) return;
    var zeile = knopf.closest('.position-zeile');
    if (!zeile) return;
    if (!hatDaten(werteVon(zeile)) || !window.Portal || !window.Portal.bestaetigen) return entfernen(zeile);
    var nr = zeile.querySelector('.position-nr').textContent;
    window.Portal.bestaetigen({ titel: 'Position entfernen?', text: 'Position ' + nr + ' enthält Angaben. Sie gehen beim Entfernen verloren.', knopf: 'Entfernen', gefahr: true })
      .then(function (ok) { if (ok) entfernen(zeile); });
  });

  container.addEventListener('input', function (e) {
    if (e.target && e.target.name === 'posBetrag') totalAktualisieren();
  });

  if (hinzufuegenBtn) {
    hinzufuegenBtn.addEventListener('click', function () {
      var zeile = document.createElement('div');
      zeile.className = 'position-kasten position-zeile position-neu';
      zeile.innerHTML =
        '<div class="position-kopf"><h2 class="h5 einst-titel position-titel">Position <span class="position-nr"></span></h2>' +
        '<button type="button" class="btn btn-link zeile-entfernen position-x" aria-label="Position entfernen"><span aria-hidden="true">&#10005;</span></button></div>' +
        '<div class="row g-2 position-felder">' +
        '<div class="col-md-6 col-xl-4"><label class="form-label small">Konto</label>' +
        '<select class="form-select" name="posKontoId" aria-label="Konto">' + kontoOptionsHtml + '</select></div>' +
        '<div class="col-md-3 col-xl-2"><label class="form-label small">Betrag CHF</label>' +
        '<input type="text" inputmode="decimal" class="form-control" name="posBetrag" aria-label="Betrag in Franken" placeholder="z.B. 61.75"></div>' +
        '<div class="col-md-3 col-xl-2"><label class="form-label small">Auslage-Datum</label>' +
        '<input type="date" class="form-control" name="posAuslageDatum" aria-label="Auslage-Datum"></div>' +
        '<div class="col-md-6 col-xl-4"><label class="form-label small">Verwendungszweck</label>' +
        '<input type="text" class="form-control" name="posBeschreibung" aria-label="Verwendungszweck" maxlength="' + maxText + '"></div>' +
        '<div class="col-12 col-xl-6"><label class="form-label small">Beleg</label>' +
        '<input type="file" class="form-control position-beleg-input" aria-label="Beleg (PDF, PNG oder JPEG)" accept="application/pdf,image/png,image/jpeg" required></div>' +
        '</div>';
      container.appendChild(zeile);
      aktualisieren();
      var erstes = zeile.querySelector('select');
      if (erstes) erstes.focus({ preventScroll: false });
    });
  }

  // Beleg-Dateifelder bekommen kurz vor dem Senden positionsgenaue Namen: Ein leeres <input type="file"> fehlt im
  // Multipart-Body ganz, die Zuordnung zu posKontoId[i] wäre sonst verschoben (gleicher Kniff wie aufsplitten-assistent.js).
  var form = document.querySelector('form[action="/spesen"]');
  if (form) {
    form.addEventListener('submit', function () {
      zeilen().forEach(function (zeile, i) {
        var fileInput = zeile.querySelector('.position-beleg-input');
        if (fileInput) fileInput.name = 'posBeleg_' + i;
      });
    });
  }

  aktualisieren();
})();
