# ERG Trainer: Protokoll und Datenformat

Referenz für die spätere native Android-App (Kotlin). Die Web-App ist so aufgeteilt, dass jede Schicht 1:1 portiert werden kann:

| Datei | Inhalt | Kotlin-Gegenstück |
|---|---|---|
| `js/ftms.js` | Bytes ⇄ Objekte (FTMS, Cycling Power, Heart Rate). Keine Bluetooth-API. | `FtmsCodec.kt` (pure, unit-testbar) |
| `js/workout.js` | Workout-JSON, Validierung, Zeitachse (`flatten`, `targetAt`), Statistik | `Workout.kt` + kotlinx.serialization |
| `js/player.js` | Ablauf: verstrichene Zeit → ERG-Zielwatt, Pause/Skip/Intensität | `WorkoutPlayer.kt` im ViewModel |
| `js/ble-web.js` | Web-Bluetooth-Transport, Reconnect, Simulator | `TrainerBle.kt` (Android BluetoothGatt, Foreground Service) |
| `js/app.js` | Oberfläche | Jetpack Compose |

## Bluetooth (FTMS, Service 0x1826)

Der JetBlack Victory spricht Bluetooth FTMS (wie bei Zwift, Rouvy, MyWhoosh) und kann **nur eine Bluetooth-Verbindung gleichzeitig** halten. Die JetBlack-App und andere Trainings-Apps müssen geschlossen sein.

| Characteristic | UUID | Richtung | Nutzung |
|---|---|---|---|
| Fitness Machine Feature | 0x2ACC | read | 2× uint32 LE. Target-Bit 3 = Leistungsvorgabe (ERG) |
| Indoor Bike Data | 0x2AD2 | notify | Leistung, Trittfrequenz, Speed, ggf. Puls |
| Supported Power Range | 0x2AD8 | read | sint16 min, sint16 max, uint16 Schritt (W) |
| Fitness Machine Control Point | 0x2AD9 | write + indicate | Steuerbefehle |
| Fitness Machine Status | 0x2ADA | notify | 0xFF = Steuerung verloren → neu anfordern |

Zusätzlich optional: Cycling Power 0x1818/0x2A63 (Fallback für Trittfrequenz aus Kurbeldaten), Heart Rate 0x180D/0x2A37 (Bluetooth-Bridge des Victory oder eigener Gurt).

### Ablauf ERG

1. Verbinden, Notifications auf 0x2AD2, 0x2ADA und Indications auf 0x2AD9 einschalten.
2. `00` Request Control → Antwort `80 00 01`.
3. `07` Start/Resume.
4. Pro Sekunde, wenn sich der Wert ändert: `05 LL HH` Set Target Power (sint16 LE, 1 W). Beispiel 250 W → `05 FA 00`.
5. Ende: `08 01` Stop (Pause wäre `08 02`). Die App setzt in Pausen stattdessen 50 W.

Control-Point-Antwort: `80 <opcode> <result>`, result 1 = ok, 2 = nicht unterstützt, 3 = ungültiger Parameter, 4 = fehlgeschlagen, 5 = Steuerung nicht erlaubt.

GATT-Operationen müssen nacheinander laufen (Warteschlange); Android verträgt keine parallelen Writes.

### Indoor Bike Data (0x2AD2)

uint16 Flags, danach Felder in dieser Reihenfolge, nur wenn das Bit gesetzt ist:

| Bit | Feld | Typ | Einheit |
|---|---|---|---|
| 0 | **invertiert**: 0 ⇒ Instantaneous Speed vorhanden | uint16 | 0,01 km/h |
| 1 | Average Speed | uint16 | 0,01 km/h |
| 2 | Instantaneous Cadence | uint16 | 0,5 U/min |
| 3 | Average Cadence | uint16 | 0,5 U/min |
| 4 | Total Distance | uint24 | m |
| 5 | Resistance Level | sint16 | – |
| 6 | Instantaneous Power | sint16 | W |
| 7 | Average Power | sint16 | W |
| 8 | Energy: total uint16, pro h uint16, pro min uint8 | | kcal |
| 9 | Heart Rate | uint8 | bpm |
| 10 | MET | uint8 | 0,1 |
| 11 | Elapsed Time | uint16 | s |
| 12 | Remaining Time | uint16 | s |

## Workout-Format (JSON, Version 1)

```json
{
  "format": "erg-workout", "version": 1,
  "id": "w…", "name": "Sweet Spot 3 × 10",
  "unit": "ftp",
  "steps": [
    { "type": "ramp", "duration": 600, "from": 0.45, "to": 0.7, "label": "Einfahren" },
    { "type": "repeat", "count": 3, "steps": [
      { "type": "steady", "duration": 600, "power": 0.9, "label": "Sweet Spot" },
      { "type": "steady", "duration": 300, "power": 0.55, "label": "Erholung" }
    ]}
  ]
}
```

- `unit`: `"ftp"` (Werte als Anteil der FTP, 0.9 = 90 %) oder `"watts"`.
- `duration` in Sekunden. `repeat` darf nur eine Ebene tief sein.
- Zielwatt zum Zeitpunkt t: Abschnitt suchen, bei Rampen linear interpolieren, mit Intensität (50–150 %) multiplizieren, auf den Leistungsbereich des Trainers begrenzen.

Tests: `node test/run.mjs`

## Garmin / FIT (`js/fit.js`)

Eigener, abhängigkeitsfreier FIT-Encoder (Protokoll 2.0, Little Endian, CRC-16 nach FIT-SDK). Geprüft mit dem offiziellen `@garmin/fitsdk`-Decoder (Integrität ok, alle Nachrichten lesbar).

**Fahrt (`encodeActivity`)**, Dateityp 4 (activity), Hersteller 255 (development):
file_id → event (timer start) → record je Sekunde (Leistung, Kadenz, Puls, Speed, Distanz aus Speed integriert) → event (stop_all) → lap je Workout-Abschnitt → session (sport cycling, sub_sport indoor_cycling, Ø/max, NP, TSS, IF, FTP, Arbeit) → activity.
Upload: connect.garmin.com → Importieren → Daten importieren. Strava/TrainingPeaks nehmen dieselbe Datei.

**Workout (`encodeWorkout`)**, Dateityp 5 (workout): workout + workout_step. Leistungsziel als custom range: 0–1000 = % FTP (Gerät nutzt seine eigene FTP), >1000 = Watt + 1000. Rampen werden in 1-Minuten-Stufen zerlegt, Intervall-Blöcke als `repeat_until_steps_cmplt`. Auf den Edge per USB nach `Garmin/NewFiles`.

Fahrten werden lokal gespeichert (letzte 30, kompakt als `[s, W, rpm, bpm, km/h×10, Abschnitt]`).
