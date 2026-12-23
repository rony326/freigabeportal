// Filter-Klappe (views/_filter_klappe.ejs): ab 576 px ist der Filter immer offen. Neuere Browser erledigen das
// per CSS (::details-content); dieses Skript setzt zusätzlich `open`, damit auch ältere Browser den Filter zeigen,
// und gibt der Klappe die Klasse `filter-klappe-fest`, die die Zusammenfassung ausblendet. Ohne JS bleibt die
// Zusammenfassung antippbar, der Filter also erreichbar.
(function () {
  'use strict';
  var breit = window.matchMedia('(min-width: 576px)');
  var klappen = document.querySelectorAll('details.filter-klappe');
  function anwenden() {
    Array.prototype.forEach.call(klappen, function (k) {
      if (breit.matches) {
        k.open = true;
        k.classList.add('filter-klappe-fest');
      } else {
        k.classList.remove('filter-klappe-fest');
      }
    });
  }
  anwenden();
  if (breit.addEventListener) breit.addEventListener('change', anwenden);
  else if (breit.addListener) breit.addListener(anwenden);
})();
