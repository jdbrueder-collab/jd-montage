# Montage-App für eine weitere meta-Firma einrichten

Jede Firma, die für meta arbeitet, bekommt **ihre eigene Kopie** der App: eigene Datenbank, eigener Server, eigene App-Adresse. Die Daten der Firmen sind dadurch komplett getrennt.

## Was die Firma vorher braucht

1. **Eine eigene E-Mail-Adresse nur für meta**, zum Beispiel `firmenname.meta@gmail.com`. Über diese Adresse läuft alles mit meta: Aufträge, Unterlagen, Montageberichte, Abrechnungen, Sichtabnahmen und die Rechnungen der Subunternehmer. meta bekommt diese Adresse als Kontakt für alle Aufträge.
2. **Lexware Office** mit
   - einem API-Schlüssel (Einstellungen → Erweiterungen → Public API → „Neuen Schlüssel erstellen“),
   - je einem Kunden „Meta Trennwandanlagen GmbH & Co. KG“ mit Land Deutschland und Land Luxemburg,
   - den Drucklayouts „Standard“ und „Luxemburg“.
3. Die E-Mail-Adresse des Inhabers für die Anmeldung.

## Was ihr einmal je Firma macht

1. **Supabase:** auf supabase.com ein neues Projekt anlegen (Region Frankfurt). Die Projektkennung steht in der Adresse `supabase.com/dashboard/project/<KENNUNG>`.
2. **GitHub:** ein neues Repository für die App der Firma anlegen.
3. **Google:** in der Google Cloud Console (OAuth-Zustimmung) die meta-Adresse der Firma als Testnutzer eintragen. Ohne Prüfung durch Google gehen bis zu 100 Testnutzer.
4. **Skript starten** im Ordner `jd-montage`:

   ```powershell
   powershell -ExecutionPolicy Bypass -File neue-firma\neue-firma.ps1 -Projekt <KENNUNG> -Firma "Muster Montage" -AppUrl "https://<name>.github.io/<repo>/" -Inhaber "chef@beispiel.de" -Ziel "C:\Pfad\zum\neuen\Repo"
   ```

   Das Skript
   - spielt Datenbank, Regeln und Zeitpläne auf,
   - lädt die Server-Funktionen hoch,
   - erzeugt die Schlüssel für Benachrichtigungen,
   - legt den Inhaber an und trägt den Firmennamen ein,
   - kopiert die App-Dateien mit eigener `config.js` in den Zielordner,
   - verbindet das meta-Postfach (Google-Anmeldung im Browser, **mit der meta-Adresse der Firma**),
   - fragt den Lexware-Schlüssel verdeckt ab. Den tippt die Firma selbst ein.
5. **Veröffentlichen:** den Zielordner zu GitHub hochladen und GitHub Pages einschalten.
6. **Supabase → Authentication → URL Configuration:** die App-Adresse eintragen.

## Was der Inhaber danach selbst macht

Er öffnet die App-Adresse, tippt „Passwort vergessen / noch keins?“, bekommt einen Code per Mail und legt sein Passwort fest. Dann geht er unter **Setup → Einrichtungs-Assistent** alles durch:

1. Anmeldung
2. Firmendaten (Name, Rechtsform, Anschrift, Telefon, Monteursnummer)
3. Eigenes Postfach für meta (zeigt, welche Adresse verbunden ist)
4. Lexware Office (zeigt gefundene Kunden und Layouts)
5. Adressen bei meta (vorbelegt)
6. Preisliste und Positionen
7. Team einladen
8. Handy und Benachrichtigungen

Grün ist erledigt, rot fehlt noch. Sind alle grün, schließt er die Einrichtung ab.

## Updates

Neue Funktionen kommen aus `jd-montage`. Für eine Firma: die App-Dateien (`index.html`, `claude-shim.js`, `sw.js`, `version.json`) in ihren Ordner kopieren und hochladen, die Server-Funktionen mit `functions deploy … --project-ref=<KENNUNG>` hochladen. `config.js` der Firma bleibt, wie sie ist.

## Kosten

Jede Firma ist ein eigenes Supabase-Projekt. Die ersten zwei Projekte sind kostenlos, darüber kostet jedes Projekt monatlich.
