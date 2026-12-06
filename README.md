# ERG Trainer

Web-App (Chrome auf Android), die sich per Bluetooth mit einem FTMS-Smarttrainer (getestet für JetBlack Victory) verbindet und im ERG-Modus die Leistung nach selbst erstellten Workouts vorgibt.

- Läuft ohne Build: die Dateien statisch über https hosten (z. B. GitHub Pages) und in Chrome öffnen. Über „Zum Startbildschirm hinzufügen“ wird sie wie eine App installiert und funktioniert offline.
- Ohne Trainer: Einstellungen → Simulator verbinden.
- Workouts liegen lokal im Browser; Export/Import als JSON.
- Trainingsplan: `plan.json` (Format `erg-plan`) wird beim Öffnen geladen. Neue Plan-Workouts erscheinen oben in „Workouts“, das Workout des Tages ist morgens vorausgewählt; gelöschte bleiben gelöscht, ältere als 14 Tage verschwinden.
- Protokoll und Datenformat für die spätere Kotlin-App: [docs/PROTOCOL.md](docs/PROTOCOL.md)
- Tests: `node test/run.mjs`
