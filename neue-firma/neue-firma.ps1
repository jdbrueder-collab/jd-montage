# Richtet die Montage-App für eine weitere Firma ein, die für meta arbeitet.
# Jede Firma bekommt ihre eigene Datenbank, ihren eigenen Server und ihre eigene App-Adresse.
#
# Vorher (einmal je Firma, siehe ANLEITUNG.md):
#   1. Bei supabase.com ein neues Projekt anlegen (Region Frankfurt). Die Projektkennung steht in der Adresse:
#      https://supabase.com/dashboard/project/<KENNUNG>
#   2. Bei GitHub ein neues Repository für die App der Firma anlegen und GitHub Pages einschalten.
#   3. Supabase-Anmeldung auf diesem Rechner:  npx.cmd --yes supabase@3.2.0 login
#
# Aufruf im Ordner jd-montage:
#   powershell -ExecutionPolicy Bypass -File neue-firma\neue-firma.ps1 -Projekt <KENNUNG> -Firma "Muster Montage" -AppUrl "https://<name>.github.io/<repo>/" -Inhaber "chef@beispiel.de" -Ziel "C:\Pfad\zum\neuen\Repo"
param(
  [Parameter(Mandatory = $true)][string]$Projekt,
  [Parameter(Mandatory = $true)][string]$Firma,
  [Parameter(Mandatory = $true)][string]$AppUrl,
  [Parameter(Mandatory = $true)][string]$Inhaber,
  [Parameter(Mandatory = $true)][string]$Ziel
)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
$sb = @("--yes", "supabase@3.2.0")
function Schritt($t) { Write-Host "`n▶ $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host "  ✓ $t" -ForegroundColor Green }
if (-not $AppUrl.EndsWith("/")) { $AppUrl += "/" }
$url = "https://$Projekt.supabase.co"

Schritt "1/8 Datenbank einrichten (Tabellen, Regeln, Zeitpläne)"
$tmp = Join-Path $env:TEMP "jd-neue-firma-$Projekt"
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force "$tmp\supabase\migrations" | Out-Null
Copy-Item "$root\supabase\config.toml" "$tmp\supabase\" -ErrorAction SilentlyContinue
Get-ChildItem "$root\supabase\migrations\*.sql" | ForEach-Object {
  # Zeitpläne rufen den Server der neuen Firma auf, nicht den von JD Brüder
  (Get-Content $_.FullName -Raw -Encoding UTF8).Replace("glxnvjpoipcienngybmj", $Projekt) | Set-Content "$tmp\supabase\migrations\$($_.Name)" -Encoding UTF8 -NoNewline
}
Push-Location $tmp
npx.cmd @sb link --project-ref $Projekt
npx.cmd @sb db push --yes
Pop-Location
Ok "Datenbank steht"

Schritt "2/8 Server-Funktionen hochladen"
foreach ($fn in "sync", "gmail", "ai") { npx.cmd @sb functions deploy $fn "--project-ref=$Projekt" --use-api --yes }
Ok "sync, gmail, ai hochgeladen"

Schritt "3/8 Schlüssel für Benachrichtigungen und Google erzeugen"
$v = node "$PSScriptRoot\gen-vapid.mjs" | ConvertFrom-Json
$g = (Get-Content "$root\google-client.json" -Raw | ConvertFrom-Json).installed
$env_datei = Join-Path $tmp "secrets.env"
@(
  "VAPID_KEYS=$($v.geheim)",
  "GMAIL_CLIENT_ID=$($g.client_id)",
  "GMAIL_CLIENT_SECRET=$($g.client_secret)",
  "APP_URL=$AppUrl"
) | Set-Content $env_datei -Encoding UTF8
try { npx.cmd @sb secrets set --env-file $env_datei "--project-ref=$Projekt" --yes } finally { Remove-Item $env_datei -Force }
Ok "Benachrichtigungen und Google-Zugang hinterlegt"

Schritt "4/8 Inhaber anlegen ($Inhaber)"
$keys = npx.cmd @sb projects api-keys "--project-ref=$Projekt" -o json | ConvertFrom-Json
$service = ($keys | Where-Object { $_.name -eq "service_role" }).api_key
$anon = ($keys | Where-Object { $_.name -eq "anon" }).api_key
$pub = ($keys | Where-Object { $_.type -eq "publishable" } | Select-Object -First 1).api_key
if (-not $pub) { $pub = $anon }
$h = @{ apikey = $service; Authorization = "Bearer $service"; "Content-Type" = "application/json" }
$u = Invoke-RestMethod -Method Post -Uri "$url/auth/v1/admin/users" -Headers $h -Body (@{ email = $Inhaber; email_confirm = $true } | ConvertTo-Json)
Invoke-RestMethod -Method Post -Uri "$url/rest/v1/app_owner" -Headers ($h + @{ Prefer = "resolution=ignore-duplicates" }) -Body (@{ id = $u.id } | ConvertTo-Json) | Out-Null
Invoke-RestMethod -Method Post -Uri "$url/rest/v1/docs" -Headers ($h + @{ Prefer = "resolution=merge-duplicates" }) -Body (@{ col = "einstellungen"; id = "allgemein"; data = @{ firmaName = $Firma; ownerId = $u.id } } | ConvertTo-Json -Depth 4) | Out-Null
$service = $null
Ok "Inhaber angelegt – meldet sich mit „Passwort vergessen / noch keins?“ an und legt sein Passwort fest"

Schritt "5/8 App-Dateien für $Firma kopieren"
New-Item -ItemType Directory -Force $Ziel | Out-Null
$dateien = "index.html", "claude-shim.js", "sw.js", "manifest.webmanifest", "termin.html", "version.json", "icon-192.png", "icon-512.png", "icon-rund-512.png"
foreach ($d in $dateien) { if (Test-Path "$root\$d") { Copy-Item "$root\$d" $Ziel -Force } }
@"
// Öffentliche Angaben der App von $Firma (Schutz läuft über die Datenbank-Regeln)
window.JD_CONFIG = {
  url: "$url",
  key: "$pub",
  vapid: "$($v.oeffentlich)",
  firma: "$Firma"
};
"@ | Set-Content "$Ziel\config.js" -Encoding UTF8
Ok "App liegt in $Ziel – dort committen und zu GitHub hochladen"

Schritt "6/8 meta-Postfach der Firma verbinden"
Write-Host "  Im Browser mit der EIGENEN meta-Adresse der Firma anmelden (z. B. firmenname.meta@gmail.com)." -ForegroundColor Yellow
node "$root\connect-gmail.mjs" $Projekt

Schritt "7/8 Lexware-Schlüssel der Firma hinterlegen"
Write-Host "  Den Schlüssel gibt die Firma selbst ein (Lexware → Einstellungen → Erweiterungen → Public API)." -ForegroundColor Yellow
& "$root\set-lexware-key.ps1" -Projekt $Projekt

Schritt "8/8 Fertig"
Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
Write-Host @"

  Nächste Schritte:
  • Ordner $Ziel zu GitHub hochladen, GitHub Pages einschalten → $AppUrl
  • Bei Supabase unter Authentication → URL Configuration die Adresse $AppUrl eintragen
  • Bei Google (Cloud Console → OAuth-Zustimmung) die meta-Adresse der Firma als Testnutzer eintragen
  • $Inhaber öffnet $AppUrl, meldet sich an und geht unter Setup → Einrichtungs-Assistent alles durch
"@ -ForegroundColor Green
