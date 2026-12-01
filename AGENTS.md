# Projektregeln

## Texteingaben in Tests

- Textwerte in Komponenten- und Browser-Tests direkt setzen, etwa mit
  `fireEvent.change` oder Playwright `locator.fill()`, wenn der Feldwert oder
  seine fachliche Wirkung Gegenstand des Tests ist.
- Zeichenweise Eingabe nur verwenden, wenn einzelne Tastaturereignisse oder
  deren Reihenfolge für das konkret geprüfte Verhalten unverzichtbar sind.
  Den Grund im Testnamen oder direkt am Aufruf festhalten.
- Für Zwischenstände getrennte Feldwerte setzen. Tastaturkürzel, Fokuswechsel
  und Tastaturnavigation gezielt auslösen, wenn der Test genau diese Bedienung
  absichert.
