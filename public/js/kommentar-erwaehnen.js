// Autocomplete für @Erwähnungen im Kommentarfeld (views/_kommentare.ejs, docs/kommentare.md).
// Tippt man "@", erscheint eine Auswahl aller aktiven Personen; beim Weitertippen wird gefiltert (Vor- oder Nachname,
// ohne Rücksicht auf Gross-/Kleinschreibung und Akzente). Pfeiltasten wählen, Enter/Tab übernehmen, Esc schliesst.
// Ohne JavaScript tippt man "@Vorname Nachname" von Hand; der Server prüft in jedem Fall.
(function () {
  'use strict';

  var MAX_TREFFER = 8;

  function norm(s) {
    return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  // Der "@…"-Teil direkt vor dem Cursor: "@" am Wortanfang, danach höchstens zwei Wörter.
  function aktuellerToken(feld) {
    var pos = feld.selectionStart;
    var vor = feld.value.slice(0, pos);
    var m = /(^|[\s(])@(|[\p{L}\p{N}_-]+(?:[ \u00A0][\p{L}\p{N}_-]*)?)$/u.exec(vor);
    if (!m) return null;
    return { start: pos - m[2].length - 1, ende: pos, text: m[2] };
  }

  function passt(person, woerter) {
    if (!woerter.length) return true;
    var teile = norm(person.name).split(/\s+/);
    return woerter.every(function (w) {
      return teile.some(function (t) { return t.indexOf(w) === 0; });
    });
  }

  function init(feld) {
    var daten;
    try { daten = JSON.parse(feld.dataset.erwaehnbar || '[]'); } catch (e) { return; }
    var liste = document.getElementById(feld.dataset.erwaehnenListe);
    var status = document.getElementById(feld.dataset.erwaehnenStatus);
    var hinweis = document.getElementById(feld.dataset.erwaehnenHinweis);
    if (!daten.length || !liste) return;

    var treffer = [];
    var aktiv = -1;
    var token = null;

    feld.setAttribute('role', 'combobox');
    feld.setAttribute('aria-autocomplete', 'list');
    feld.setAttribute('aria-haspopup', 'listbox');
    feld.setAttribute('aria-expanded', 'false');
    feld.setAttribute('aria-controls', liste.id);

    function schliessen() {
      liste.hidden = true;
      aktiv = -1;
      feld.setAttribute('aria-expanded', 'false');
      feld.removeAttribute('aria-activedescendant');
    }

    function markiere(i) {
      var items = liste.children;
      if (aktiv >= 0 && items[aktiv]) items[aktiv].setAttribute('aria-selected', 'false');
      aktiv = i;
      if (i >= 0 && items[i]) {
        items[i].setAttribute('aria-selected', 'true');
        feld.setAttribute('aria-activedescendant', items[i].id);
        if (items[i].scrollIntoView) items[i].scrollIntoView({ block: 'nearest' });
      } else {
        feld.removeAttribute('aria-activedescendant');
      }
    }

    function waehle(i) {
      var person = treffer[i];
      if (!person || !token) return;
      var davor = feld.value.slice(0, token.start);
      var danach = feld.value.slice(token.ende);
      var einfuegen = '@' + person.name + ' ';
      feld.value = davor + einfuegen + danach.replace(/^[ \u00A0]/, '');
      var cursor = (davor + einfuegen).length;
      feld.setSelectionRange(cursor, cursor);
      schliessen();
      feld.focus();
      zeigeHinweis();
    }

    function aktualisiere() {
      token = aktuellerToken(feld);
      if (!token) { schliessen(); return; }
      var woerter = norm(token.text).split(/\s+/).filter(Boolean);
      treffer = daten.filter(function (p) { return passt(p, woerter); }).slice(0, MAX_TREFFER);
      if (!treffer.length) { schliessen(); if (status) status.textContent = 'Keine Person gefunden.'; return; }
      liste.textContent = '';
      treffer.forEach(function (p, i) {
        var li = document.createElement('li');
        li.id = liste.id + '-' + i;
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', 'false');
        li.className = 'erwaehnen-eintrag';
        var name = document.createElement('span');
        name.textContent = p.name;
        li.appendChild(name);
        if (p.extern) {
          var marke = document.createElement('small');
          marke.className = 'text-body-secondary';
          marke.textContent = 'wird hinzugezogen';
          li.appendChild(marke);
        }
        // mousedown statt click: das Feld behält den Fokus, die Auswahl bleibt offen bis zur Übernahme.
        li.addEventListener('mousedown', function (e) { e.preventDefault(); waehle(i); });
        liste.appendChild(li);
      });
      liste.hidden = false;
      feld.setAttribute('aria-expanded', 'true');
      markiere(0);
      if (status) status.textContent = treffer.length + (treffer.length === 1 ? ' Vorschlag' : ' Vorschläge') + ', mit Pfeiltasten wählen.';
    }

    // Hinweis unter dem Feld: wer durch diesen Kommentar neu hinzugezogen wird.
    function zeigeHinweis() {
      if (!hinweis) return;
      var text = norm(feld.value);
      var neue = daten.filter(function (p) {
        if (!p.extern) return false;
        var i = text.indexOf('@' + norm(p.name));
        return i !== -1 && (i === 0 || /[\s(]/.test(text[i - 1]));
      }).map(function (p) { return p.name; });
      if (neue.length) {
        hinweis.textContent = neue.join(', ') + (neue.length === 1 ? ' wird' : ' werden') + ' zu diesem Vorgang hinzugezogen und können ihn ansehen (PDF, Verlauf, Kommentare), aber nicht bearbeiten.';
        hinweis.hidden = false;
      } else {
        hinweis.hidden = true;
      }
    }

    feld.addEventListener('input', function () { aktualisiere(); zeigeHinweis(); });
    feld.addEventListener('click', aktualisiere);
    feld.addEventListener('blur', function () { setTimeout(schliessen, 100); });
    feld.addEventListener('keydown', function (e) {
      if (liste.hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); markiere((aktiv + 1) % treffer.length); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); markiere((aktiv - 1 + treffer.length) % treffer.length); }
      else if (e.key === 'Enter' || e.key === 'Tab') { if (aktiv >= 0) { e.preventDefault(); waehle(aktiv); } }
      else if (e.key === 'Escape') { e.preventDefault(); schliessen(); }
    });
    zeigeHinweis();
  }

  document.addEventListener('DOMContentLoaded', function () {
    Array.prototype.forEach.call(document.querySelectorAll('[data-erwaehnbar]'), init);
  });
})();
