# CLAUDE.md

Fork von castles/OSCWebMixer2 (MIT), Basis `2be020e`, Version 2.5.9. Ein Webmixer, mit dem Musiker ihren Monitormix an DiGiCo-Pulten (SD/Quantum) im Browser selbst einstellen.

**Ziel: ein Update mit neuer Oberfläche und mehr Sicherheit, kein neues System.** Installation, Start, Docker-Betrieb und Funktionsumfang bleiben wie im Original.

Der Nutzer programmiert nicht selbst und arbeitet an einem Windows-PC. Antworte auf Deutsch, erkläre kurz und verständlich, starte Simulator und Server selbst und sag ihm, welche Adresse er im Browser öffnen soll. Code, Bezeichner und Commits auf Englisch.

## Was sich nicht ändern darf

- `npm install` und `npm start` genügen auf Windows, macOS und Linux.
- `docker build -t oscwebmixer2:latest .` und `docker compose up -d` funktionieren unverändert, mit `network_mode: host` und dem Volume `./config:/webmixer/config`.
- Musiker rufen die Adresse des Servers ohne Zusatz auf (`/`), der Admin `/admin`. Standardport 80.
- Das Pult sieht den Server weiterhin als „DiGiCo iPad“.
- `config/global.json`, `state.json` und `presets.json` bleiben für das Original lesbar, damit ein Zurückwechseln klappt. Neue Einstellungen kommen in eine eigene Datei `config/mixes.json`.
- Alle Originalfunktionen bleiben: Aux-Auswahl, Pegel, Panorama, Gruppen, Icons, Farben, Reihenfolge, Snapshot-Name, Presets, externe OSC-Geräte, Plugins (`handleOSC(message, {broadcast, cache, send})`), DiGiCo-iPads parallel.

Nicht Teil des Projekts: `.exe`/`.dmg`-App, eigene Audio-Verarbeitung, FOH-Funktionen, QR-Codes in der Oberfläche.

## Sicherheit am Pult (gilt immer)

- Entwickle und teste nur gegen `tools/mock-desk.js` auf `127.0.0.1`. Sende nie an ein echtes Pult, außer der Nutzer verlangt es in dieser Sitzung ausdrücklich.
- Erfinde keine OSC-Adressen. Neue Adressen erst nach Mitschnitt am echten Pult verwenden und in `docs/osc-protocol.md` mit Pultmodell und Softwareversion eintragen.
- Nach Verbindung, Wiederverbindung oder Session-Wechsel nie Werte ans Pult senden. Das Pult ist die Wahrheit: erst lesen, dann anzeigen.
- Unbekannte Werte als unbekannt anzeigen und sperren, nicht als 0 oder „Aus“.
- Der Fork ist öffentlich. Keine echten IP-Adressen, WLAN-Namen, Passwörter oder Session-Daten committen.

## Bestätigte OSC-Adressen

Quelle ist der Code des Originals. Abfrage jeweils mit angehängtem `/?`.

- `/Console/Channels/?` (Antwort u. a. `/Console/Input_Channels`)
- `/Console/Aux_Outputs/modes` (1 = mono, 2 = stereo)
- `/Console/Session/!` (Session gewechselt, alles neu laden)
- `/Input_Channels/{ch}/Channel_Input/name`
- `/Input_Channels/{ch}/Aux_Send/{aux}/send_level` (dB, -150 bis +10)
- `/Input_Channels/{ch}/Aux_Send/{aux}/send_pan` (0 = links, 0.5 = Mitte, 1 = rechts)
- `/Aux_Outputs/{aux}/Buss_Trim/name`
- `/Snapshots/Current_Snapshot`, `/Snapshots/names/?`, `/Snapshots/name`, `/Snapshots/Rename_Snapshot/{n}`

## Rechte

Alles ist verboten, was nicht ausdrücklich erlaubt ist. Der Server entscheidet, nie der Browser.

- **Musiker** (ohne Anmeldung): sehen die Liste der freigegebenen Mixe und wählen einen. Danach dürfen sie nur `send_level` und bei Stereo `send_pan` der dafür sichtbaren Kanäle in genau diesem Mix lesen und ändern. Werte anderer Mixe erhalten sie nicht.
- **Admin** (`/admin`): Passwort über `ADMIN_PASSWORD` wie im Original. Der Schutz gilt für alle Admin-Seiten, Admin-Schnittstellen und Admin-WebSockets. Ohne gesetztes Passwort bleibt der Bereich offen wie im Original, zeigt aber eine deutliche Warnung.
- Jede Nachricht wird geprüft: Adresse, Mix, Kanal, endliche Zahl, Wertebereich, eingestellte Pegelgrenze.
- OSC per UDP nimmt der Server nur vom eingetragenen Pult und von eingetragenen externen Geräten an.
- Zu jeder Regel gehört ein Test, der sie zu umgehen versucht.

## Fehler im Original, zuerst beheben

1. Jeder WebSocket-Client kann beliebige Adressen und Werte ans Pult schicken.
2. Jedes Gerät im Netz kann per UDP an den OSC-Port Befehle schicken, die ans Pult weitergereicht werden.
3. `/config`, `/aux`, `/channels` und `/api/presets/*` haben keinen Admin-Schutz.
4. Nach `/Console/Session/!` startet ein zweiter WebSocket-Server auf demselben HTTP-Server (`handleUpgrade() was called more than once`).
5. Der Server lauscht auf allen Netzwerkkarten. Neu: Umgebungsvariable `BIND_ADDRESS` für HTTP und UDP, Standard wie bisher alle.
6. Doppeltipp setzt einen Fader auf -150 dB.
7. `tools/mock-desk.js` liest die veraltete `config.json` statt `config/global.json`.
8. `npm audit` meldet Hinweise. Prüfen, welche hier wirklich relevant sind.

## Oberfläche

Maßgeblich ist der Entwurf in `entwurf/`. Farben, Maße, Texte und Verhalten von dort übernehmen. Die Dateien brauchen eine eigene Laufzeit: als Quelltext lesen, nicht ausliefern. Namen, Werte und Adressen darin sind Beispiele.

| Datei | Zeigt |
|---|---|
| `Handy.dc.html` | Mix-Auswahl, Fader, Bühne |
| `Tablet.dc.html` | dasselbe auf iPad und Tablet, quer und hoch (`Tablet-hoch.dc.html` bindet sie nur ein) |
| `Main.dc.html` | alle Mixe am Computer, nur für den Admin |
| `Zentrale.dc.html` | Startseite von `/admin` |
| `Einrichtung.dc.html` | Mixe einrichten |

### Musiker

- Start mit „Welcher Mix ist deiner?“. Ein Tipp öffnet den Mix. Das Gerät merkt sich die Wahl, „Mix wechseln“ führt zurück. Belegte Mixe zeigen „wird benutzt“ und fragen vor dem Öffnen nach.
- Handy, iPad und andere Tablets sind gleichrangig, im Browser auf iOS, iPadOS und Android.
  - Handy: Fader waagerecht, Umschalter zwischen Fader und Bühne.
  - Tablet quer: Fader senkrecht links, Bühne rechts, beide gleichzeitig sichtbar.
  - Tablet hoch: Fader oben, Bühne darunter.
  - Drehen des Geräts behält Mix, Gruppe und ausgewählten Kanal. Die Ansicht richtet sich nach der Fensterbreite, nicht nach dem Gerätetyp, damit auch Split View auf dem iPad funktioniert.
  - Hat ein Mix mehr Kanäle, als nebeneinander passen, wird waagerecht geblättert. Bedienflächen werden nicht kleiner als 44 px.
- Fader und Bühne sind zwei Ansichten derselben Werte. Jede Änderung ist sofort in beiden und auf allen Geräten sichtbar.
- Fader sind relativ: Berühren wählt nur aus, erst Ziehen ändert. Kein Doppeltipp-Reset. Mehrere Finger gleichzeitig. Scrollen bewegt keinen Fader.
- Bühne: waagerecht = Panorama, näher am Musiker = lauter, oberer Rand = aus.
- Tasten „100 % L“, „Mitte“, „100 % R“ für den gewählten Kanal, in der Admin-Ansicht je Kanal.
- Mono sperrt das gesamte Panorama: Tasten, Regler und waagerechtes Ziehen.
- In-Ear zeigt Fader und Bühne, Monitorbox nur Fader.
- „Sperren“ schützt vor versehentlichem Berühren.
- Verbindungsverlust groß anzeigen und Bedienung sperren.

### Einrichtung

- Ziel: Ein Mix ist in unter einer Minute fertig.
- Namen von Mixen und Kanälen kommen vom Pult. Der Admin kann sie überschreiben. Eigene Namen sind reine Anzeigenamen und werden nicht ans Pult gesendet (das Original sendet sie). „Namen vom Pult laden“ verwirft die eigenen Namen.
- Stereo oder Mono kommt vom Pult. Einen Stereo-Mix kann der Admin auf Mono stellen und so das Panorama sperren. Mono am Pult bleibt mono.
- Je Mix: freigegeben ja/nein, In-Ear oder Monitorbox, sichtbare Kanäle, höchster Pegel. Liegt ein Wert am Pult über der Grenze, wird er nicht automatisch gesenkt.
- Umschalten zwischen In-Ear und Monitorbox sendet nichts ans Pult und geht im laufenden Betrieb.
- Kanäle per Tipp zeigen oder verbergen, dazu „Alle“, „Keine“, „Auswahl auf alle Mixe übertragen“ und Vorlagen.
- Beim ersten Start die vorhandene Kanal- und Aux-Auswahl aus `state.json` übernehmen.

### Technik der Oberfläche

- Reines HTML, CSS und JavaScript als ES-Module, kein Framework und kein zusätzlicher Build-Schritt zum Starten. In kleine Dateien aufteilen.
- Bedienung per Pointer Events. Bewegung direkt im DOM. Höchstens etwa 30 Nachrichten pro Sekunde und Fader, der Endwert wird immer gesendet.
- Während ein Finger einen Fader hält, überschreiben eingehende Werte ihn nicht.
- Keine Inhalte aus dem Internet laden, das WLAN hat womöglich keinen Zugang. Schrift Barlow (OFL) mitliefern.
- Bedienflächen mindestens 44 px, einzige Ausnahme sind die drei schmalen Panorama-Tasten der Admin-Ansicht. Lesbar bei wenig Licht.
- Mixing Station ist nur Vorbild für die Bedienlogik. Keine Logos, Icons oder Grafiken übernehmen.
- Alte Oberfläche bis zur Abnahme unter `/classic`, mit denselben Rechten wie die neue.

## Befehle

```bash
npm install
npm run mock-desk -- --channels 48 --auxes 12   # simuliertes Pult
npm start                                       # Webmixer
npm test
npm run build                                   # nur nach Änderungen an web/mixer.js oder web/mixer.css
```

Im Simulator-Betrieb ist die Pult-Adresse `127.0.0.1`. Ist Port 80 belegt, in `config/global.json` einen anderen eintragen.

## Phasen

0. **Fundament:** Tests für das heutige Verhalten, Simulator um Session-Wechsel, Aussetzer und Mono/Stereo je Aux erweitern.
1. **Sicherheit:** Fehlerliste oben, Rechte.
2. **Musiker-Oberfläche:** Mix-Auswahl, Fader, Bühne, für Handy und Tablet.
3. **Einrichtung:** neue Admin-Seiten.
4. **Abnahme:** Test auf dem Mac mit echtem Pult durch den Nutzer, dann Version `v3.0.0` und Anleitung für Update und Rückweg.
5. **Danach:** EQ des Aux-Ausgangs, falls das Pult ihn freigibt. Nie den Kanal-EQ anbieten, er verändert den Saalton. Standard gesperrt, Freigabe je Mix.

Phasen nicht vermischen. Vor jeder Phase einen kurzen Plan zeigen und auf Freigabe warten.

## Arbeitsweise

- Ein Branch je Aufgabe, kleine Commits. Fehlerbehebungen getrennt von der neuen Oberfläche, damit sie dem Original angeboten werden können.
- Zu jeder Fehlerbehebung ein Test, der vorher fehlschlägt.
- Fertig heißt: Tests grün, gegen den Simulator im Browser geprüft, Oberfläche in 390 × 844, 744 × 1133, 820 × 1180, 1024 × 768 und 1180 × 820 px angesehen.
- Pull Requests ans Original nur, wenn der Nutzer es verlangt.
- Neue Abhängigkeiten nur mit Begründung.
- `LICENSE` bleibt unverändert, das Original wird in der README genannt.
