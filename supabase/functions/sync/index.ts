// Automatischer Mail-Abruf für die Montage-App.
// Läuft alle 15 Minuten über den Zeitplan in der Datenbank (pg_cron) und auf Knopfdruck durch Admins.
// Holt meta-Mails aus dem verbundenen Postfach, legt Aufträge an / aktualisiert sie, speichert
// PDF- und Bild-Anhänge im Auftrag und lässt Claude das Aufmaß-Deckblatt auslesen.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "jsr:@supabase/supabase-js@2.119.1";
import { DOMParser } from "npm:linkedom@0.18.5";
import * as webpush from "jsr:@negrel/webpush@0.3.0";
import { accessToken, b64urlToStd, firmaText, gmail, message, mime, setFirma } from "../_shared/gmail.ts";
import {
  art, cleanSubject, DECK_FELDER, kundeAusAbrechnung, DECK_PROMPT, eigenerText, findeAuftrag, idOf, istAbnahmeVerguetung, istEigenerBericht, korrekturLesen, korrekturPositionen, kwAusMail, mitAbgerechnet, nrAusMail,
  parseAbrechnung, parseUebersicht, parseZusage, rechnungsZeile, reklaAufstellung, splitBV, unterlagen, vonMeta,
} from "../_shared/meta.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-secret",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const DEFAULT_QUERY = "(from:meta.de OR to:meta.de OR \"@meta.de\") newer_than:60d";
const MAX_NACHRICHTEN = 40;   // pro Lauf, Rest beim nächsten Lauf
const MAX_DATEIEN = 25;       // Anhänge pro Lauf
const MAX_LAUFZEIT = 110_000; // ms, danach sauber aufhören
const SPERRE = 10 * 60_000;   // ein Lauf gleichzeitig

const parseHTML = (h: string) => new DOMParser().parseFromString(h, "text/html");
const admin = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  await firmaLaden(db);
  let quelle = "manuell"; const startZeit = Date.now();
  try {
    // Anmeldung neuer Leute (ohne Login): Zugang anfragen / persönlichen Code einlösen
    const vorab = await req.clone().json().catch(() => ({}));
    if (vorab?.zugang) return json(await zugang(db, vorab.zugang));
    // Terminabstimmung: Antwortseite für den Bauleiter (termin.html, ohne Login – Zugang nur über den geheimen Link)
    if (vorab?.terminInfo || vorab?.terminAntwort) return json(await terminOeffentlich(db, vorab));
    // Zugriff: Zeitplan mit Geheimnis aus der Datenbank, sonst nur Admins
    const secret = req.headers.get("x-sync-secret");
    if (secret) {
      const { data } = await db.from("app_secrets").select("value").eq("name", "sync").maybeSingle();
      if (!data || data.value !== secret) return json({ code: "forbidden", message: "Kein Zugriff." }, 403);
      quelle = "zeitplan";
      // Nur lesen: Mails im Postfach suchen (z. B. um neue Mail-Arten wie Stornos kennenzulernen)
      const body = await req.json().catch(() => ({}));
      if (body?.suche) return json(await suche(String(body.suche), Math.min(+body.anzahl || 10, 25)));
      if (body?.nachholen) return json(await abruf(db, "nachholen", String(body.nachholen)));
      // Unterlagen/Zusagen für vorhandene Aufträge aus älteren Mails nachladen – legt keine neuen Aufträge an
      if (body?.ergaenzen) return json(await abruf(db, "ergaenzen", "", { abfrage: String(body.ergaenzen), nurBestehende: true }));
      // Stündlich: Erinnerungs-Mail an meta (zur eingestellten Uhrzeit) und um 6, 7, 17 und 18 Uhr „Berichte prüfen“ an die Chefs
      if (body?.erinnerung) { const r: any = await metaErinnerung(db, false); try { r.berichte = await berichtErinnerung(db); } catch (e: any) { r.berichte = { fehler: e.message || String(e) }; } return json(r); }
      // Jede Minute: hat sich im Postfach etwas getan? Nur dann laufen Abruf und Zuordnung
      // „Berichte prüfen“ auch hier: der Aufruf jede Minute kommt zuverlässiger durch als der stündliche (je Stunde trotzdem nur einmal)
      if (body?.schnell) { try { await berichtErinnerung(db); } catch (_) { /* nächste Minute erneut */ } try { await mailAusgang(db); } catch (_) { /* nächste Minute erneut */ } return json(await schnell(db)); }
      // Fertige Aufträge mit Lexware-Rechnungen abgleichen (lexFertig: "probe" = nur auflisten, "anwenden" = eindeutige → erledigt)
      // Mailverkehr je Auftrag: {mailArchiv:"probe"} nur zählen, {mailArchiv:1} ablegen
      if (body?.mailArchiv) { try { return json(await mailArchiv(db, 100_000, body.mailArchiv === "probe")); } catch (e: any) { return json({ fehler: e.message || String(e) }); } }
      if (body?.lexFertig) { try { return json(await lexFertig(db, body.lexFertig === "anwenden")); } catch (e: any) { return json({ fehler: e.message || String(e) }); } }
      // Unterlagen vorhandener Aufträge neu auslesen (z. B. nach besserer Auslese) – nur offene Aufträge, wenige pro Lauf
      if (body?.dokNachlesen) return json(await dokNachlesen(db, Math.min(+body.anzahl || 3, 6), String(body.ab || "")));
    } else {
      const user = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
      });
      const body = await req.json().catch(() => ({}));
      // Benachrichtigungen: meta meldet „abholbereit“, oder Test an die eigenen Geräte (alle freigegebenen Nutzer)
      if (body?.abholbereit || body?.pushTest || body?.reklamation || body?.subBericht || body?.subFreigabe || body?.termin || body?.nachricht || body?.kalender || body?.verlaufNotiz) {
        const { data: member } = await user.rpc("is_member");
        const { data: u } = await user.auth.getUser();
        if (!member || !u?.user) return json({ code: "approval_required", message: "Kein Zugriff." }, 403);
        // Verlauf: eigene Notiz zum Auftrag (z. B. „Galeriebild trotz Datum genommen“) – wer, steht automatisch dabei
        if (body.verlaufNotiz) { const v = body.verlaufNotiz || {}; await db.from("verlauf").insert({ auftrag: String(v.id || "").slice(0, 60), uid: u.user.id, art: "notiz", text: String(v.text || "").slice(0, 400) }); return json({ ok: true }); }
        if (body.reklamation) return json(await pushReklamation(db, String(body.reklamation)));
        if (body.subBericht) return json(await pushSubBericht(db, String(body.subBericht)));
        if (body.subFreigabe) return json(await pushSubFreigabe(db, String(body.subFreigabe)));
        if (body.termin) return json(await pushTermin(db, String(body.termin), u.user.id));
        if (body.nachricht) return json(await pushNachricht(db, String(body.nachricht), u.user.id));
        if (body.kalender) return json(await kalenderEintrag(db, String(body.kalender), u.user.email || ""));
        return json(body.pushTest ? await pushTest(db, u.user.id) : await pushAbholbereit(db, String(body.abholbereit)));
      }
      const { data: owner } = await user.rpc("is_owner");
      if (!owner) return json({ code: "approval_required", message: "Nur Admins dürfen Mails abrufen." }, 403);
      // Admin: Lexware Office (Verbindung prüfen, Rechnungsentwurf anlegen, Stand der Rechnung holen)
      if (body?.lexStatus) return json(await lexStatus(db));
      if (body?.einrichtung) return json(await einrichtungStatus(db));
      if (body?.verlauf) { const { data, error } = await db.from("verlauf").select("am,uid,art,felder,text").eq("auftrag", String(body.verlauf)).order("am", { ascending: false }).limit(300); return json(error ? { fehler: error.message } : { liste: data || [] }); }
      if (body?.lexRechnung) return json(await lexRechnung(db, String(body.lexRechnung)));
      if (body?.lexVorschau) return json(await lexRechnung(db, String(body.lexVorschau), false, true));
      if (body?.lexSenden) return json(await lexSenden(db, String(body.lexSenden)));
      if (body?.lexTestSenden) return json(await lexTestSenden(String(body.lexTestSenden)));
      // Admin: Mailverkehr je Auftrag
      if (body?.mailsFuer) return json(await mailsFuer(db, String(body.mailsFuer)));
      if (body?.mailsOffen) return json(await mailsOffen(db));
      if (body?.mailNeu) return json(await mailArchiv(db, 30_000)); // nach einer Antwort aus der App: gleich ablegen
      if (body?.mailText) return json(await mailText(db, String(body.mailText)));
      if (body?.mailZuordnen) return json(await mailZuordnen(db, body.mailZuordnen));
      if (body?.lexAbgleich) return json(await lexAbgleich(db, String(body.lexAbgleich)));
      if (body?.lexDatei) { try { return json({ pdf: await lexPdf(encodeURIComponent(String(body.lexDatei))) }); } catch (e: any) { return json({ fehler: e.message || String(e) }); } } // unsere Rechnung ansehen
      if (body?.lexSuche) return json(await lexSuche(db));
      if (body?.lexStorno) return json(await lexStorno(db, String(body.lexStorno), String(body.grund || "").slice(0, 300)));
      // Admin: Unterlagen eines Auftrags komplett neu auslesen
      if (body?.dokLesen) {
        const id = String(body.dokLesen), o = await getDoc(db, "auftraege", id); const log: string[] = [];
        if (!o) return json({ fehler: "Auftrag nicht gefunden" });
        const n = await deckblattAusGespeicherten(db, id, o, log);
        return json({ n, log });
      }
      // Admin: Erinnerung zum Testen sofort senden (an die eigene Adresse oder an alle Empfänger)
      if (body?.erinnerung) return json(await metaErinnerung(db, true, body.an ? String(body.an) : ""));
    }
    const ergebnis: any = await abruf(db, quelle);
    // Neue Aufträge: Bauleiter automatisch fragen, ob montagefertig und wann (wenn in den Einstellungen eingeschaltet)
    if (!ergebnis.uebersprungen && 125_000 - (Date.now() - startZeit) > 20_000) { try { ergebnis.autoTermin = await autoTerminAnfragen(db); (ergebnis.autoTermin.log || []).forEach((l: string) => ergebnis.log?.push(l)); } catch (e: any) { ergebnis.autoTerminFehler = e.message || String(e); } }
    const rest = 125_000 - (Date.now() - startZeit); // Edge-Funktion darf nicht zu lange laufen
    // Entwürfe in Lexware: sobald dort fertig geschrieben, Rechnungsnummer holen → Auftrag rutscht nach „Erledigt“
    if (quelle === "zeitplan" && rest > 25_000) { try { ergebnis.lexEntwuerfe = await lexEntwuerfePruefen(db); } catch (e: any) { ergebnis.lexEntwuerfeFehler = e.message || String(e); } }
    if (quelle === "zeitplan") { try { ergebnis.statistik = await monatsStatistikMelden(db); } catch (e: any) { ergebnis.statistikFehler = e.message || String(e); } }
    if (quelle === "zeitplan" && rest > 15_000) { try { ergebnis.mailArchiv = await mailArchiv(db, Math.min(40_000, rest - 10_000)); } catch (e: any) { ergebnis.mailArchivFehler = e.message || String(e); } }
    return json(ergebnis);
  } catch (e: any) {
    console.error(e);
    return json({ code: e.code || "upstream_error", message: e.message || String(e) }, e.code === "server_not_connected" || e.code === "needs_reauth" ? 409 : 502);
  }
});

// ---------- Zugang für neue Leute: Code gibt JD Brüder persönlich heraus ----------
// Sammlung „zugang“ (nur für Admins lesbar), je E-Mail ein Eintrag: Name, Firma, Telefon, Wunsch,
// und – sobald der Chef ihn erzeugt hat – code, rolle, codeBis. Einlösen legt den Nutzer an, trägt die Rolle ein
// und gibt einen einmaligen Anmelde-Schlüssel zurück (es wird keine Mail verschickt).
const MAILRX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
async function nutzerIdVon(db: any, email: string) {
  const { data } = await db.from("profiles").select("id").ilike("email", email).limit(1);
  return data?.[0]?.id || "";
}
async function istBekannt(db: any, email: string) {
  const { data: adm } = await db.from("admin_emails").select("email").eq("email", email).limit(1);
  if (adm?.length) return true;
  const id = await nutzerIdVon(db, email);
  if (!id) return false;
  const { data: own } = await db.from("app_owner").select("id").eq("id", id).limit(1);
  if (own?.length) return true;
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  return !!rollen.map?.[id];
}
async function zugang(db: any, z: any) {
  const email = String(z?.email || "").trim().toLowerCase();
  if (!MAILRX.test(email) || email.length > 120) return { fehler: "Bitte eine gültige E-Mail-Adresse eingeben." };
  const ex = await getDoc(db, "zugang", email);
  const kurz = (v: any, n = 80) => String(v || "").trim().slice(0, n);
  if (z.art === "pruefen") return { bekannt: await istBekannt(db, email), wartet: !!ex, hatCode: !!ex?.code };
  if (z.art === "anfrage") {
    if (!kurz(z.name)) return { fehler: "Bitte deinen Namen eintragen." };
    const wunsch = ["monteur", "sub", "hersteller"].includes(z.wunsch) ? z.wunsch : "sub";
    await setDoc(db, "zugang", email, { ...(ex || {}), email, name: kurz(z.name), firma: kurz(z.firma), tel: kurz(z.tel, 40), wunsch, am: Date.now() });
    if (!ex && !/@example\.(com|org)$/.test(email)) {
      try { await pushSenden(db, await chefIds(db), { titel: "Neue Anmeldung", text: `${kurz(z.name)}${kurz(z.firma) ? " (" + kurz(z.firma) + ")" : ""} möchte in die App – Code unter Setup erzeugen.`, url: "#setup" }); } catch (_) { /* Push ist optional */ }
    }
    return { wartet: true };
  }
  if (z.art === "einloesen") {
    const code = String(z.code || "").replace(/\D/g, "");
    if (!ex?.code) return { fehler: "Für diese Adresse gibt es noch keinen Code. JD Brüder gibt dir den Code persönlich." };
    if ((ex.versuche || 0) >= 5) return { fehler: "Zu viele falsche Versuche. Bitte bei JD Brüder einen neuen Code holen." };
    if (Date.now() > (ex.codeBis || 0)) return { fehler: "Der Code ist abgelaufen. Bitte bei JD Brüder einen neuen Code holen." };
    if (code !== String(ex.code)) {
      await setDoc(db, "zugang", email, { ...ex, versuche: (ex.versuche || 0) + 1 });
      return { fehler: "Der Code stimmt nicht." };
    }
    let id = await nutzerIdVon(db, email);
    if (!id) {
      const { data, error } = await db.auth.admin.createUser({ email, email_confirm: true, user_metadata: { name: ex.name || "" } });
      if (error && !/already/i.test(error.message)) throw error;
      id = data?.user?.id || await nutzerIdVon(db, email);
    }
    if (!id) throw new Error("Nutzer konnte nicht angelegt werden.");
    if (ex.name) await db.from("profiles").update({ name: ex.name }).eq("id", id);
    const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
    const rolle = ["chef", "monteur", "sub", "hersteller"].includes(ex.rolle) ? ex.rolle : "monteur";
    await setDoc(db, "einstellungen", "rollen", { ...rollen, map: { ...(rollen.map || {}), [id]: rolle }, info: { ...(rollen.info || {}), [id]: { firma: ex.firma || "", name: ex.name || "", tel: ex.tel || "" } } });
    await db.from("docs").delete().match({ col: "zugang", id: email });
    await db.from("docs").delete().match({ col: "anfragen", id });
    const { data: link, error: le } = await db.auth.admin.generateLink({ type: "magiclink", email });
    if (le) throw le;
    return { ok: true, rolle, token_hash: link.properties.hashed_token };
  }
  return { fehler: "Unbekannte Aktion." };
}

// ---------- Handy-Benachrichtigungen (Web-Push) ----------
// Abos: Sammlung „push“ (je Gerät ein Eintrag mit uid und Push-Abo). Schlüssel: Secret VAPID_KEYS (JWK-Paar).
let pushServer: any = null;
async function pushServerHolen() {
  if (pushServer) return pushServer;
  const roh = Deno.env.get("VAPID_KEYS"); if (!roh) throw new Error("Benachrichtigungen sind noch nicht eingerichtet (VAPID_KEYS fehlt).");
  const keys = await webpush.importVapidKeys(JSON.parse(roh), { extractable: false });
  pushServer = await webpush.ApplicationServer.new({ contactInformation: "mailto:jd.brueder.meta@gmail.com", vapidKeys: keys });
  return pushServer;
}
let firmaAm = 0;
async function firmaLaden(db: any) { // Name der Firma aus den Einstellungen (für Mails und Meldungen), alle 5 Minuten neu
  if (Date.now() - firmaAm < 300_000) return; firmaAm = Date.now();
  try { setFirma(((await getDoc(db, "einstellungen", "allgemein")) || {}).firmaName || ""); } catch (_) { /* bleibt */ }
}
/** Einrichtungs-Assistent: was ist verbunden, was fehlt noch? (nur Inhaber) */
async function einrichtungStatus(db: any) {
  const r: any = { push: !!Deno.env.get("VAPID_KEYS"), ki: !!Deno.env.get("ANTHROPIC_API_KEY") };
  try { const p = await gmail("profile"); r.gmail = { ok: true, adresse: p.emailAddress || "" }; } catch (e: any) { r.gmail = { ok: false, fehler: e.message || String(e) }; }
  r.lex = await lexStatus(db);
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {}; r.letzterAbruf = s.letzterAbruf || null;
  return r;
}
async function pushSenden(db: any, uids: Set<string>, nachricht: { titel: string; text: string; url: string }) {
  nachricht = { ...nachricht, titel: firmaText(nachricht.titel), text: firmaText(nachricht.text) };
  const abos = Object.entries(await getCol(db, "push")).map(([id, a]: [string, any]) => ({ id, ...a })).filter((a: any) => uids.has(a.uid));
  const server = await pushServerHolen();
  let gesendet = 0;
  for (const a of abos) {
    try { await server.subscribe(a.sub).pushTextMessage(JSON.stringify(nachricht), { ttl: 24 * 3600, urgency: "high" }); gesendet++; }
    catch (e: any) { if (/\b(403|404|410)\b/.test(String(e?.response?.status ?? e?.message ?? ""))) await db.from("docs").delete().match({ col: "push", id: a.id }); }
  }
  return { gesendet, geraete: abos.length };
}
async function chefIds(db: any) {
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  const { data } = await db.from("app_owner").select("id");
  return new Set<string>([...(data || []).map((r: any) => r.id), ...Object.entries(rollen.map || {}).filter(([, r]) => r === "chef").map(([id]) => id)]);
}
/** meta hat „abholbereit“ bestätigt → Chefs benachrichtigen (einmal je Bestätigung) */
async function pushAbholbereit(db: any, id: string) {
  const o = await getDoc(db, "auftraege", id);
  const b = o?.abholbereitBestaetigt;
  if (!o || o.prodStatus !== "abholbereit" || !b?.am) return { gesendet: 0, grund: "nicht abholbereit" };
  if (Date.now() - b.am > 15 * 60_000) return { gesendet: 0, grund: "Bestätigung zu alt" };
  if (o.abholbereitGemeldetAm && o.abholbereitGemeldetAm >= b.am) return { gesendet: 0, grund: "schon gemeldet" };
  await updDoc(db, "auftraege", id, { abholbereitGemeldetAm: Date.now() });
  const r = await pushSenden(db, await chefIds(db), {
    titel: `Abholbereit: ${o.nr}`,
    text: [o.bauvorhaben, o.plzOrt].filter(Boolean).join(", ") + (b.name ? `\nBestätigt von ${b.name}` : ""),
    url: APP_URL + "#a-" + id,
  });
  return r;
}
/** Neue Reklamation (oder Leerfahrt) → Chefs sofort benachrichtigen (einmal je Reklamation) */
const URSACHEN_TEXT: Record<string, string> = { selbst: "Selbst verursacht", baustelle: "Baustelle nicht montagefertig", teile: "Fehlerhafte Teile", sonst: "Sonstiges" };
/** Abgleich Montagebericht ↔ Montageabrechnung (gleiche Zuordnung wie die Seite „Buchhaltung“ in der App) */
const META_ART: [RegExp, string | null | ((m: RegExpMatchArray) => string)][] = [[/^D-KM$/i,"km"],[/LUX/i,null],[/Vorderfront.*ohne\s*Fu/i,"vorderfront_ohne_fussluft"],[/Vorderfront\s*h.ngend|h.ngende\s*Kab/i,"haengende_kabine"],[/Aufsatz.*Vorderfront/i,"aufsatz_vorderfront"],[/Aufsatz.*Trennwand/i,"aufsatz_trennwand"],[/Vorderfront/i,"vorderfront"],
 [/Trennwand.*geteilt.*ohne\s*Fu/i,"trennwand_geteilt_ohne_fussluft"],[/Trennwand.*geteilt/i,"trennwand_geteilt"],[/Trennwand.*(zw\.|zwischen).*(o\.\s*FL|ohne)/i,"trennwand_zwischen_mauerwerk_o_fl"],[/Trennwand.*(zw\.|zwischen)/i,"trennwand_zwischen_mauerwerk"],[/Trennwand.*ohne\s*Fu/i,"trennwand_ohne_fussluft"],[/Trennwand.*40/i,"trennwand_40_mm"],[/Trennwand/i,"trennwand"],
 [/Seitenwand.*ohne\s*Fu/i,"seitenwand_ohne_fussluft"],[/Seitenwand/i,"seitenwand"],[/Auftragspauschale/i,"auftragspauschale"],[/Montagestunde/i,"stunden"],[/Passschnitt/i,"passschnitt"],[/Aussparung/i,"aussparung"],[/Feinsteinzeug|FSZ/i,"bohrung_fsz"],[/^Abnahme/i,"abnahme"],[/Schamwand/i,"schamwand"],[/Aussteifung/i,"aussteifung_boden_decke"],[/Schattenfuge/i,"schattenfuge"],[/Sonderh/i,"sh_zulage"],[/BLENDE/i,"blende"],
 [/^D-([1-5])\.?\s*OG/i,(m) => `vertragen_${m[1]}og`],[/^D-.[NB]$|bernachtung/i,"hotel_uebernachtung"],[/REKLPAU|R-PAUSCH/i,"reklapauschale_bei_fremdverschulden"],[/^D-UZV|Unterbankzentral/i,"unterbankzentralverriegelung"],[/^D-SPW|Spritzwand/i,"spritzwand"],[/^D-GA0?[12]\b/i,"sitzbank_ga01_ga02"],[/^D-GA0?7/i,"sitzbank_ga07"],[/^D-GA0?9/i,"sitzbank_ga09"],
 [/^D-FV$|Fliesenversprung/i,"fliesenversprung_schliessen"],[/^D-DEMONT/i,"demontage_ohne_entsorgung"],[/^D-SOZU|^D-RH$|Rollenhalter|Sonderdr/i,"sonderdruecker_rollenhalter_etc"],[/^D-ZUSOD/i,"andere_duebel"],[/Versiegelung/i,"versiegelung"],[/Spiegel/i,"spiegel"],[/Schiebet.r.*Dusch/i,"schiebetuere_dusche"],[/Schiebet.r/i,"schiebetuere"],[/Rahment.r/i,"rahmentuere"],[/Klappb.nk/i,"klappbaenke"],
 [/Vorh.ng.*schiene/i,"vorhangschiene"],[/Vorh.ng/i,"vorhaenge"],[/Ablage/i,"ablage"],[/Abschr.g/i,"abschraegung"],[/Abwinkl/i,"abwinklung"],[/Tropfkante/i,"tropfkante_an_tuer"],[/Schlie.blech/i,"schliessblech_feilen"],[/berwurf/i,"ueberwurfverriegelung"],[/Mehraufwand/i,"mehraufwand"]];
function metaKey(artikel: string): string | null | undefined { const a = String(artikel || "").trim(); for (const [re, k] of META_ART) { const m = a.match(re); if (m) return typeof k === "function" ? k(m) : k; } return undefined; }
const zahl = (v: any) => { const x = parseFloat(String(v ?? "").replace(",", ".")); return isNaN(x) ? 0 : x; };
const rund = (x: number) => Math.round(x * 100) / 100;
/** Was meta weniger abgerechnet hat als im Montagebericht steht – z. B. ["Trennwand 6 statt 17"]; leer = passt oder nicht prüfbar */
async function abgleichFehlt(db: any, fid: string, f: any): Promise<{ fehlt: string[]; ziel: string }> {
  if (f.art === "abnahme" || !(f.positionen || []).length) return { fehlt: [], ziel: fid };
  const orders = await getCol(db, "auftraege"), lohn = Object.values(await getCol(db, "lohnberichte")) as any[];
  const lp = ((await getDoc(db, "einstellungen", "lohnpositionen"))?.items || []) as any[];
  const hid = f.auftragId || fid;
  const ids = f.art === "andere" ? Object.keys(orders).filter((i) => (f.fuer || []).includes(orders[i].nr))
    : [hid, ...Object.keys(orders).filter((i) => i !== hid && orders[i].abgerechnetMit && orders[i].abgerechnetMit === f.nr)];
  const ours: Record<string, number> = {}, meta: Record<string, number> = {};
  const rollen = ((await getDoc(db, "einstellungen", "rollen"))?.map || {}) as Record<string, string>;
  for (const id of new Set(ids)) {
    const o = orders[id]; if (!o?.abschluss || o.berichtTyp === "leerfahrt") continue;
    const t: Record<string, number> = {};
    // Hauptbericht: Den Bericht an meta schreibt JD Brüder allein – der Anteil des Subs zählt nur für seine Bezahlung
    // Standard seit 22.12.2026 (wie in der App): Sub mit JD Brüder im Team → nur unser Bericht zählt; vorher gesendete bleiben beim Zusammenzählen
    const team = (o.monteure || []).some((u: string) => rollen[u] && rollen[u] !== "sub" && rollen[u] !== "hersteller");
    const mitSub = (o.monteure || []).some((u: string) => rollen[u] === "sub");
    const gem = o.gemeinsam != null ? !!o.gemeinsam : mitSub && team && !(o.berichtVonSub || (o.abschluss && rollen[o.abschluss.by] === "sub"));
    const haupt = gem && (o.hauptbericht === true || !(o.berichtStatus === "gesendet" && (o.berichtGesendetAm || 0) < Date.UTC(2026, 11, 22, 20, 0)));
    lohn.filter((l) => l.auftragId === id && !(o.nachgetragen?.[l.uid] && !o.nachgetragen[l.uid].imEinsatz) && !(haupt && rollen[l.uid] === "sub")).forEach((l) => {
      const m = { ...(l.mengen || {}), ...Object.fromEntries(Object.entries(o.kontrolle?.[l.uid]?.plus || {}).filter(([, v]) => v != null && v !== "")) };
      Object.entries(m).forEach(([k, v]) => { const q = zahl(v); if (q) t[k] = (t[k] || 0) + q; }); });
    delete t.auftragspauschale;
    if (Object.keys(t).some((k) => k !== "stunden") && !/^R[\s-]?\d/i.test(String(o.nr || "").trim()) && lp.some((p) => p.k === "auftragspauschale")) t.auftragspauschale = 1;
    const b = o.bericht || {};
    const km = zahl(b.istKm) + (o.leerfahrten || []).reduce((a: number, x: any) => a + zahl(x.km), 0) + (o.einsatz?.hotelFahrten || []).reduce((a: number, x: any) => a + zahl(x?.km), 0);
    if (km) t.km = km;
    const sh = (b.sonder || []).filter((x: any) => String(x?.arbeit || "").trim()).reduce((a: number, x: any) => a + (zahl(x.personen) || 1) * zahl(x.min) / 60, 0);
    if (sh > (t.stunden || 0)) t.stunden = sh;
    Object.entries(t).forEach(([k, v]) => (ours[k] = rund((ours[k] || 0) + v)));
  }
  const ziel = [...new Set(ids)].find((i) => orders[i]) || fid;
  if (!Object.keys(ours).length) return { fehlt: [], ziel };
  const abn = await Promise.all([...new Set(ids)].flatMap((i) => [getDoc(db, "finanzen", i + "~abnahme"), getDoc(db, "finanzen", i + "~nachtrag"), getDoc(db, "finanzen", i + "~nachtrag2")]));
  [f, ...abn].filter(Boolean).forEach((x: any) => (x.positionen || []).forEach((p: any) => { const k = metaKey(p.artikel), q = zahl(p.menge); if (k && q) meta[k] = rund((meta[k] || 0) + q); }));
  const name = (k: string) => k === "km" ? "Kilometer" : k === "stunden" ? "Montagestunden" : lp.find((p) => p.k === k)?.label || k;
  const fz = (x: number) => String(x).replace(".", ",");
  return { ziel, fehlt: Object.keys(ours).filter((k) => (meta[k] || 0) < ours[k] && !f.abgleich?.ok?.[k]).map((k) => `${name(k)} ${fz(meta[k] || 0)} statt ${fz(ours[k])}`) };
}
/** Neue Montageabrechnung von meta → Chefs fragen, ob die Rechnung geschrieben werden soll */
async function pushAbrechnung(db: any, id: string, f: any) {
  const kunde = f.kunde === "lu" ? "meta Luxemburg 🇱🇺" : "meta Deutschland 🇩🇪";
  const betrag = Number(f.summe || 0).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
  // Abgleich mit dem Montagebericht: fehlt etwas → „Bericht nicht korrekt“ statt „Rechnung freigeben?“
  let fehlt: string[] = [], ziel = String(f.auftragId || id); try { ({ fehlt, ziel } = await abgleichFehlt(db, id, f)); } catch (e) { console.error(e); }
  if (fehlt.length) return await pushSenden(db, await chefIds(db), { titel: `⚠️ Bericht nicht korrekt: ${f.nr}`, text: `meta hat weniger abgerechnet – ${fehlt.slice(0, 4).join(", ")}${fehlt.length > 4 ? " …" : ""}. Antippen zum Prüfen`, url: APP_URL + "#buch~" + encodeURIComponent(ziel) }).catch((e) => console.error(e));
  if (f.korrigiertAus) { const alt = Number(f.korrigiertAus.summe || 0).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
    return await pushSenden(db, await chefIds(db), { titel: `✓ Korrigierte Abrechnung ${f.nr}`, text: `meta hat korrigiert: ${betrag} netto (vorher ${alt}) – antippen zum Prüfen und Freigeben`, url: APP_URL + "#a-" + id }); }
  await pushSenden(db, await chefIds(db), { titel: `💶 Abrechnung ${f.nr}: Rechnung freigeben?`, text: `${kunde} · ${betrag} netto${f.art === "abnahme" ? " (Sichtabnahme)" : ""} – antippen zum Freigeben`, url: APP_URL + "#a-" + id }).catch((e) => console.error(e));
}
async function pushReklamation(db: any, rid: string) {
  const r = await getDoc(db, "reklamationen", rid);
  if (!r || !r.am || Date.now() - r.am > 15 * 60_000) return { gesendet: 0, grund: "nicht gefunden oder zu alt" };
  if (r.gemeldetAm) return { gesendet: 0, grund: "schon gemeldet" };
  await updDoc(db, "reklamationen", rid, { gemeldetAm: Date.now() });
  const o = (await getDoc(db, "auftraege", r.auftragId)) || {};
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  const von = rollen.info?.[r.von]?.firma || rollen.info?.[r.von]?.name || "";
  return await pushSenden(db, await chefIds(db), {
    titel: `${r.leerfahrt ? "Leerfahrt" : "Reklamation"}: ${o.nr || r.auftragId}`,
    text: `${URSACHEN_TEXT[r.ursache] || r.ursache || ""}${von ? " · " + von : ""}
${String(r.text || "").slice(0, 140)}`,
    url: APP_URL + "#a-" + r.auftragId,
  });
}
/** Subunternehmer hat seinen Bericht abgeschlossen → Chefs: bitte prüfen */
async function pushSubBericht(db: any, id: string) {
  const o = await getDoc(db, "auftraege", id);
  if (!o || o.berichtStatus !== "pruefung" || !o.abschluss?.am || Date.now() - o.abschluss.am > 15 * 60_000) return { gesendet: 0, grund: "nicht zur Prüfung" };
  if (o.subBerichtGemeldetAm && o.subBerichtGemeldetAm >= o.abschluss.am) return { gesendet: 0, grund: "schon gemeldet" };
  await updDoc(db, "auftraege", id, { subBerichtGemeldetAm: Date.now() });
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  const wer = o.berichtVonSub || o.berichtVon || o.abschluss?.by;
  const { data: prof } = await db.from("profiles").select("name").eq("id", wer || "00000000-0000-0000-0000-000000000000").maybeSingle();
  const von = rollen.info?.[wer]?.firma || rollen.info?.[wer]?.name || prof?.name || (o.berichtVonSub ? "Subunternehmer" : "Mitarbeiter");
  return await pushSenden(db, await chefIds(db), {
    titel: `📝 Bericht kontrollieren: ${o.nr}`,
    text: `${von} hat den Bericht fertig geschrieben${o.bauvorhaben ? " – " + o.bauvorhaben : ""}. Antippen, kontrollieren und bestätigen.`,
    url: APP_URL + "#a-" + id,
  });
}
/** Chef hat den Bericht freigegeben → Subunternehmer: Rechnung schreiben */
async function pushSubFreigabe(db: any, id: string) {
  const o = await getDoc(db, "auftraege", id);
  const an = o?.berichtVonSub || o?.berichtVon || o?.abschluss?.by;
  if (!o?.subGeprueftAm || !an || Date.now() - o.subGeprueftAm > 15 * 60_000) return { gesendet: 0, grund: "keine neue Bestätigung" };
  if (o.subFreigabeGemeldetAm && o.subFreigabeGemeldetAm >= o.subGeprueftAm) return { gesendet: 0, grund: "schon gemeldet" };
  if ((await chefIds(db)).has(an)) return { gesendet: 0, grund: "eigener Bericht" };
  await updDoc(db, "auftraege", id, { subFreigabeGemeldetAm: Date.now() });
  return await pushSenden(db, new Set([an]), {
    titel: `Bestätigt: ${o.nr}`,
    text: `JD Brüder hat deinen Montagebericht${o.bauvorhaben ? " (" + o.bauvorhaben + ")" : ""} geprüft und bestätigt.${o.berichtVonSub ? " Du kannst jetzt deine Rechnung schreiben." : ""}`,
    url: APP_URL + "#a-" + id,
  });
}
/** Auftrag terminiert oder neu zugeteilt → die Eingeteilten bekommen eine Nachricht (je Person und Termin einmal) */
// ---------- Terminabstimmung mit dem Bauleiter ----------
const berlinZeit = (t: number) => new Date(t).toLocaleString("de-DE", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
// Kalenderwochen (Schlüssel „2026-49“) für die KW-Anfrage
// Von uns verschoben (mit dem Bauleiter besprochen): die KW von meta gilt erst wieder, wenn meta sie übernommen hat
function kwSchutz(ex: any, kw: any, jahr: any, d: number, p: any) {
  const l = ex?.kwVerschoben || [], v = l[l.length - 1];
  if (!v || v.bestaetigtAm || !kw) return false;
  if (+kw === +v.nach && (!jahr || !v.jahr || +jahr === +v.jahr)) { p.kwVerschoben = l.map((x: any, i: number) => i === l.length - 1 ? { ...x, bestaetigtAm: d } : x); p.kwMetaAlt = null; return false; }
  if (d < v.am) return true; // ältere Mail von meta
  p.kwMetaAlt = { kw: +kw, jahr: +jahr || null, am: d }; return true; // meta führt noch die alte KW
}
function isoKw(d: Date) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = x.getUTCDay() || 7; x.setUTCDate(x.getUTCDate() + 4 - day); const y = x.getUTCFullYear(); return { kw: Math.ceil(((x.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7), jahr: y }; }
function kwMontag(jahr: number, kw: number) { const s = new Date(Date.UTC(jahr, 0, 4)); const d = s.getUTCDay() || 7; s.setUTCDate(s.getUTCDate() - d + 1 + (kw - 1) * 7); return s; }
const ddmm = (d: Date, j = false) => `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${j ? d.getUTCFullYear() : ""}`;
function kwInfo(key: string) { const [j, k] = String(key).split("-").map(Number); if (!j || !k || k > 53) return null; const mo = kwMontag(j, k), fr = new Date(mo.getTime() + 4 * 86400000); return { key: `${j}-${k}`, kw: k, jahr: j, text: `KW ${k} (${ddmm(mo)}–${ddmm(fr, true)})` }; }
function kwListe(n = 16) { const w = isoKw(new Date()); const mo = kwMontag(w.jahr, w.kw); const out: any[] = []; for (let i = 1; i <= n; i++) { const x = isoKw(new Date(mo.getTime() + i * 7 * 86400000)); out.push(kwInfo(`${x.jahr}-${x.kw}`)); } return out; }
async function terminOeffentlich(db: any, b: any) {
  const t = String(b.terminInfo || b.terminAntwort?.t || "");
  if (!/^[a-z0-9]{20,64}$/i.test(t)) return { fehler: "Dieser Link ist ungültig." };
  const a = await getDoc(db, "terminanfragen", t);
  if (!a) return { fehler: "Diese Anfrage gibt es nicht mehr." };
  const o = await getDoc(db, "auftraege", a.auftragId);
  if (!o || o.storniert) return { fehler: "Dieser Auftrag ist nicht mehr aktiv. Bitte rufen Sie uns an." };
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const info: any = {
    nr: o.nr, bauvorhaben: o.bauvorhaben || "", adresse: o.adresse || [o.bauvorhaben, o.plzOrt].filter(Boolean).join(", "),
    kabinen: o.kabinen || "", vorschlaege: a.vorschlaege || [], status: a.status, antwort: a.antwort || null,
    telefon: s.firmenTelefon || "", firma: s.monteurName || "JD Brüder GbR", mail: s.antwortEmail || "",
    termin: o.terminStatus === "fest" ? o.termin : null,
    art: a.art || "termin", kws: (a.kws || []).map(kwInfo).filter(Boolean), kwListe: a.art === "kw" ? kwListe(16) : [],
  };
  if (b.terminInfo) return info;
  if (a.status === "zugesagt" && o.terminStatus === "fest") return { ...info, fehler: "Der Termin ist bereits bestätigt. Für Änderungen rufen Sie uns bitte an." };
  const r = b.terminAntwort || {};
  const bereit = r.bereit === true, name = String(r.name || "").trim().slice(0, 80), nachricht = String(r.nachricht || "").trim().slice(0, 1000);
  if (!name) return { ...info, fehler: "Bitte geben Sie Ihren Namen an." };
  let status = "nicht_bereit", termin: number | null = null;
  if (bereit && a.art === "kw") {
    const key = String(r.kw || ""), ki = kwInfo(key);
    const erlaubt = new Set([...(a.kws || []), ...info.kwListe.map((x: any) => x.key)]);
    if (!ki || !erlaubt.has(ki.key)) return { ...info, fehler: "Bitte wählen Sie eine Kalenderwoche." };
    status = (a.kws || []).includes(ki.key) ? "kw_zugesagt" : "kw_wunsch";
    // Mögliche Wochentage (Mo–Sa) der gewählten Woche, dazu optional die Woche danach als Ausweich
    const TAG = 86400000;
    const tageIn = (l: any, mo0: number) => [...new Set((Array.isArray(l) ? l : []).map(Number).filter((x) => x && x >= mo0 - TAG && x < mo0 + 7 * TAG))].sort((x, y) => x - y).slice(0, 7) as number[];
    const tageTxt = (l: number[]) => l.map((x) => new Date(x).toLocaleDateString("de-DE", { weekday: "short", timeZone: "Europe/Berlin" }).replace(".", "") + " " + new Date(x).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", timeZone: "Europe/Berlin" })).join(" · ");
    const mo = kwMontag(ki.jahr, ki.kw).getTime(), tg = Number(r.tag);
    const tage = tageIn(r.tage, mo);
    if (!tage.length && tg && tg >= mo - TAG && tg < mo + 7 * TAG) tage.push(tg);
    const tag = tage[0] || null;
    const tagText = tag ? new Date(tag).toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" }) : "";
    const tageText = tageTxt(tage);
    let ausweich: any = null;
    if (r.ausweich) {
      const w2 = isoKw(new Date(mo + 7 * TAG)), ai = kwInfo(`${w2.jahr}-${w2.kw}`);
      const at = ai ? tageIn(r.ausweich.tage, kwMontag(ai.jahr, ai.kw).getTime()) : [];
      if (ai && at.length) ausweich = { kwKey: ai.key, kwText: ai.text, tage: at, tageText: tageTxt(at) };
    }
    const antwortKw = { am: Date.now(), bereit, status, termin: null, kwKey: ki.key, kwText: ki.text, tag, tagText, tage, tageText, ausweich, name, nachricht };
    await updDoc(db, "terminanfragen", t, { status, antwort: antwortKw });
    const pk: any = { terminAnfrage: { ...(o.terminAnfrage || {}), token: t, status, antwort: antwortKw }, wunschKw: { kw: ki.kw, jahr: ki.jahr, tag, tage, ausweich, von: "bauleiter", am: Date.now() } };
    if (o.terminStatus !== "fest") { pk.kw = ki.kw; pk.jahr = ki.jahr; }
    await updDoc(db, "auftraege", a.auftragId, pk);
    await pushSenden(db, await chefIds(db), { titel: `🗓 ${status === "kw_zugesagt" ? "KW bestätigt" : "KW-Wunsch"}: ${o.nr}`, text: `${name}: ${ki.text}${tageText ? " – " + tageText : ""}${ausweich ? ` · Ausweich KW ${ausweich.kwKey.split("-")[1]}: ${ausweich.tageText}` : ""}${nachricht ? " – " + nachricht : ""}`, url: APP_URL + "#a-" + a.auftragId }).catch((e) => console.error(e));
    return { ...info, status, antwort: antwortKw, ok: true };
  }
  if (bereit) {
    const v = Number(r.termin);
    if (v && (a.vorschlaege || []).includes(v)) { status = "zugesagt"; termin = v; }
    else {
      const w = Number(r.wunsch);
      if (!w || w < Date.now() - 86400000) return { ...info, fehler: "Bitte wählen Sie einen Termin oder tragen Sie Ihren Wunschtermin ein." };
      status = "gegenvorschlag"; termin = w;
    }
  }
  const antwort = { am: Date.now(), bereit, status, termin, name, nachricht };
  await updDoc(db, "terminanfragen", t, { status, antwort });
  const patch: any = { terminAnfrage: { ...(o.terminAnfrage || {}), token: t, status, antwort } };
  if (status === "zugesagt") { patch.termin = termin; patch.terminStatus = "fest"; patch.terminQuelle = "bauleiter"; }
  await updDoc(db, "auftraege", a.auftragId, patch);
  const wann = termin ? berlinZeit(termin) : "";
  const titel = status === "zugesagt" ? `✅ Termin bestätigt: ${o.nr}` : status === "gegenvorschlag" ? `📅 Anderer Terminwunsch: ${o.nr}` : `⛔ Noch nicht montagebereit: ${o.nr}`;
  const text = status === "nicht_bereit" ? `${name}: ${nachricht || "Räume noch nicht fertig"}` : `${name}${status === "gegenvorschlag" ? " wünscht" : ":"} ${wann}${nachricht ? " – " + nachricht : ""}`;
  await pushSenden(db, await chefIds(db), { titel, text, url: APP_URL + "#a-" + a.auftragId }).catch((e) => console.error(e));
  if (status === "zugesagt") {
    await kalenderEintrag(db, a.auftragId, a.vonMail || "").catch((e) => console.error(e));
    await pushTermin(db, a.auftragId, "").catch(() => {});
  }
  return { ...info, status, antwort, termin, ok: true };
}

// Kalendereinladung (.ics) an die Kalender-Adresse – Google Kalender übernimmt sie
const b64utf8 = (x: string) => { const by = new TextEncoder().encode(x); let s = ""; by.forEach((c) => (s += String.fromCharCode(c))); return btoa(s).replace(/.{1,76}/g, "$&\r\n").trim(); };
async function kalenderEintrag(db: any, id: string, mail: string) {
  const o = await getDoc(db, "auftraege", id);
  if (!o?.termin) return { gesendet: 0, grund: "kein Termin" };
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const an = String(s.kalenderEmail || mail || "").trim();
  if (!/@/.test(an)) return { gesendet: 0, grund: "keine Kalender-Adresse (Setup → Betrieb)" };
  const absender = (await gmail("profile")).emailAddress;
  const f = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const ic = (x: string) => String(x || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const adr = o.adresse || [o.bauvorhaben, o.plzOrt].filter(Boolean).join(", ");
  const besch = [`meta-Auftrag ${o.nr}${o.kabinen ? ` · ${o.kabinen} Kabinen` : ""}`, o.bauleiterName ? `Bauleiter: ${o.bauleiterName}${o.bauleiterTel ? `, ${o.bauleiterTel}` : ""}` : "",
    o.terminAnfrage?.antwort?.name ? `Bestätigt von ${o.terminAnfrage.antwort.name}` : "", `In der App: ${APP_URL}#a-${id}`].filter(Boolean).join("\n");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//JD Brueder//Montage//DE", "METHOD:REQUEST", "BEGIN:VEVENT",
    `UID:montage-${id.replace(/[^\w-]/g, "")}@jd-montage`, `SEQUENCE:${Math.floor(Date.now() / 1000) % 2000000000}`, `DTSTAMP:${f(new Date())}`,
    `DTSTART:${f(new Date(o.termin))}`, `DTEND:${f(new Date(o.termin + 8 * 3600000))}`,
    `SUMMARY:${ic(`Montage ${o.nr}${o.bauvorhaben ? " – " + o.bauvorhaben : ""}`)}`, `LOCATION:${ic(adr)}`, `DESCRIPTION:${ic(besch)}`,
    `ORGANIZER;CN=JD Brüder Montage:mailto:${absender}`, `ATTENDEE;CN=JD Brüder;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${an}`,
    "STATUS:CONFIRMED", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const bnd = "jd" + crypto.randomUUID().replace(/-/g, "");
  const betreff = `Montage ${o.nr} – ${berlinZeit(o.termin)}`;
  const raw = [`To: ${an}`, `Subject: =?UTF-8?B?${b64utf8(betreff).replace(/\r\n/g, "")}?=`, "MIME-Version: 1.0", `Content-Type: multipart/alternative; boundary="${bnd}"`, "",
    `--${bnd}`, 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", b64utf8(`${betreff}\n${adr}\n\n${besch}`),
    `--${bnd}`, 'Content-Type: text/calendar; charset="UTF-8"; method=REQUEST', "Content-Transfer-Encoding: base64", "", b64utf8(ics), `--${bnd}--`, ""].join("\r\n");
  const rawB64 = btoa(String.fromCharCode(...new TextEncoder().encode(raw))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: rawB64 }) });
  await updDoc(db, "auftraege", id, { kalender: { am: Date.now(), an, termin: o.termin } });
  return { gesendet: 1, an };
}
async function pushTermin(db: any, id: string, von: string) {
  const o = await getDoc(db, "auftraege", id);
  if (!o || !o.termin || o.terminStatus !== "fest" || o.storniert) return { gesendet: 0, grund: "kein Termin" };
  const key = String(o.termin), gem = o.terminGemeldet || {};
  const an = (o.monteure || []).filter((m: string) => m && m !== von && gem[m] !== key);
  if (!an.length) return { gesendet: 0, grund: "niemand neu" };
  const neu = { ...gem }; an.forEach((m: string) => (neu[m] = key));
  await updDoc(db, "auftraege", id, { terminGemeldet: neu });
  const tag = new Date(o.termin).toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });
  return await pushSenden(db, new Set(an), {
    titel: `Neuer Termin: ${o.nr}`,
    text: `${tag}${o.bauvorhaben ? " · " + o.bauvorhaben : ""}${o.plzOrt ? ", " + o.plzOrt : ""} – bitte in der App bestätigen`,
    url: APP_URL + "#a-" + id,
  });
}
/** Nachricht im Auftrag → Chefs und Eingeteilte (ohne Absender) bekommen sie aufs Handy */
async function pushNachricht(db: any, nid: string, von: string) {
  const n = await getDoc(db, "nachrichten", nid);
  if (!n || n.von !== von || !n.auftragId) return { gesendet: 0, grund: "unbekannt" };
  if (n.gemeldetAm || Date.now() - (n.am || 0) > 15 * 60_000) return { gesendet: 0, grund: "schon gemeldet" };
  const o = await getDoc(db, "auftraege", n.auftragId);
  if (!o) return { gesendet: 0, grund: "kein Auftrag" };
  await updDoc(db, "nachrichten", nid, { gemeldetAm: Date.now() });
  // private Nachricht (z. B. „Menge angepasst“ an einen Sub): nur an diese Person
  const an = n.nur ? new Set<string>([String(n.nur)]) : new Set<string>([...(await chefIds(db)), ...((o.monteure || []) as string[])]);
  an.delete(von);
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  const { data: prof } = await db.from("profiles").select("name").eq("id", von).maybeSingle();
  const wer = rollen.info?.[von]?.firma || rollen.info?.[von]?.name || prof?.name || "JD Brüder";
  // Sub hat seinen Anteil (oder eine Änderung) abgegeben → als „Bericht kontrollieren“ melden, nicht als normale Nachricht
  const fertig = /^(🤝 Meine Montageabrechnung ist fertig|✏️ Meine Änderung ist fertig)/.test(String(n.text || ""));
  return await pushSenden(db, an, {
    titel: fertig ? `📝 Bericht kontrollieren: ${o.nr}` : `💬 ${o.nr} · ${wer}`,
    text: fertig ? `${wer} hat den Bericht fertig geschrieben${o.bauvorhaben ? " – " + o.bauvorhaben : ""}. Antippen, kontrollieren und bestätigen.` : String(n.text || "").slice(0, 180),
    url: APP_URL + "#a-" + n.auftragId,
  });
}
/** Morgens um 6 und 7 Uhr, abends um 17 und 18 Uhr (deutsche Zeit): Chefs erinnern, die Berichte zu prüfen – jeden Tag, je Stunde höchstens einmal */
const BERICHT_STUNDEN = [6, 7, 17, 18];
async function berichtErinnerung(db: any) {
  const jetzt = berlin();
  if (!BERICHT_STUNDEN.includes(jetzt.stunde)) return { gesendet: 0, grund: "nicht die Uhrzeit" };
  const settings = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const schluessel = `${jetzt.datum} ${jetzt.stunde}`;
  if (settings.berichtErinnerung?.zuletzt === schluessel) return { gesendet: 0, grund: "schon gesendet" };
  await updDoc(db, "einstellungen", "allgemein", { berichtErinnerung: { zuletzt: schluessel, am: Date.now() } });
  // Montage vorbei (morgens: bis gestern, abends: bis heute), aber noch nicht erledigt
  const tag = (t: number) => berlin(new Date(t)).datum;
  const abends = jetzt.stunde >= 12;
  const fehlt = Object.values(await getCol(db, "auftraege")).filter((o: any) => o.termin && !o.storniert && !o.abschluss && !o.test && !/^TEST/i.test(String(o.nr || "")) && (abends ? tag(+o.termin) <= jetzt.datum : tag(+o.termin) < jetzt.datum))
    .sort((x: any, y: any) => +x.termin - +y.termin).map((o: any) => String(o.nr || ""));
  const text = fehlt.length
    ? `Bitte prüfen, ob alle Berichte geschrieben sind. Montage vorbei, noch nicht erledigt (${fehlt.length}): ${fehlt.slice(0, 8).join(", ")}${fehlt.length > 8 ? " …" : ""}`
    : "Bitte prüfen, ob alle Berichte geschrieben sind. Laut App ist gerade nichts offen.";
  const r = await pushSenden(db, await chefIds(db), { titel: "📝 Berichte prüfen", text, url: APP_URL });
  return { ...r, offen: fehlt.length };
}
async function pushTest(db: any, uid: string) {
  return await pushSenden(db, new Set([uid]), { titel: "Benachrichtigungen sind an ✓", text: "Du bekommst Bescheid, sobald meta einen Auftrag als abholbereit meldet.", url: APP_URL });
}

// ---------- Morgendliche Erinnerung an meta ----------
// Einstellungen in einstellungen/allgemein.metaErinnerung = { aktiv, an: "a@meta.de, b@meta.de", uhrzeit: 7, tage: "werktags" }
const APP_URL = Deno.env.get("APP_URL") || "https://jdbrueder-collab.github.io/jd-montage/"; // jede Firma hat ihre eigene Adresse
const berlin = (d = new Date()) => {
  const t = Object.fromEntries(new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", weekday: "short", hour12: false }).formatToParts(d).map((p) => [p.type, p.value]));
  return { datum: `${t.year}-${t.month}-${t.day}`, stunde: +t.hour, wochentag: t.weekday };
};
// Am Monatsersten ab 8 Uhr: Chefs bekommen die Statistik des Vormonats aufs Handy (einmal je Monat)
async function monatsStatistikMelden(db: any) {
  const b = berlin(); if (!b.datum.endsWith("-01") || b.stunde < 8) return null;
  const [j, m] = b.datum.split("-").map(Number), vj = m === 1 ? j - 1 : j, vm = m === 1 ? 12 : m - 1, key = `${vj}-${String(vm).padStart(2, "0")}`;
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  if (s.statistikGemeldet === key) return null;
  const von = Date.UTC(vj, vm - 1, 1) - 2 * 3600e3, bis = Date.UTC(j, m - 1, 1) - 2 * 3600e3; // grob deutsche Zeit, reicht für die Meldung
  const alle = async (col: string) => ((await db.from("docs").select("data").eq("col", col)).data || []).map((r: any) => r.data || {});
  const imMonat = (t: any) => { const x = +t || 0; return x >= von && x < bis; };
  const fin = (await alle("finanzen")).filter((f: any) => imMonat(f.datum) && f.rechnungStatus !== "storniert");
  const umsatz = fin.reduce((a: number, f: any) => a + (+f.summe || 0), 0);
  const mont = (await alle("auftraege")).filter((o: any) => !o.storniert && o.abschluss && imMonat(o.abschluss.am) && o.berichtTyp !== "leerfahrt").length;
  const rk = (await alle("reklamationen")).filter((r: any) => imMonat(r.am) && !r.leerfahrt);
  const meta = rk.filter((r: any) => r.verursacher === "meta").length;
  const name = new Date(Date.UTC(vj, vm - 1, 15)).toLocaleDateString("de-DE", { month: "long", year: "numeric", timeZone: "Europe/Berlin" });
  const eur = umsatz.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
  await updDoc(db, "einstellungen", "allgemein", { statistikGemeldet: key });
  await pushSenden(db, await chefIds(db), { titel: `📊 ${name} ist durch – Statistik`, text: `Umsatz ${eur} · ${mont} Montagen · ${rk.length} Reklamation${rk.length === 1 ? "" : "en"}${rk.length ? ` (davon meta ${meta})` : ""}`, url: APP_URL + "#statistik~" + vj + "-" + vm });
  return { gemeldet: key, umsatz, mont, rk: rk.length };
}
async function metaErinnerung(db: any, sofort: boolean, testAn = "") {
  const settings = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const e = settings.metaErinnerung || {};
  const jetzt = berlin();
  if (!sofort) {
    if (!e.aktiv) return { gesendet: false, grund: "ausgeschaltet" };
    if (jetzt.stunde !== (+e.uhrzeit || 7)) return { gesendet: false, grund: "nicht die eingestellte Uhrzeit" };
    if (/^(Sa|So)/.test(jetzt.wochentag) && (e.tage || "werktags") === "werktags") return { gesendet: false, grund: "Wochenende" };
    if (e.zuletzt === jetzt.datum) return { gesendet: false, grund: "heute schon gesendet" };
  }
  const an = (testAn || e.an || "").split(/[,;\s]+/).map((x: string) => x.trim()).filter((x: string) => /^\S+@\S+\.\S+$/.test(x));
  if (!an.length) return { gesendet: false, grund: "keine Empfänger eingetragen" };
  const orders = await getCol(db, "auftraege");
  const offen = Object.values(orders).filter((o: any) => !o.storniert && !o.abschluss && !o.abholbereitBestaetigt)
    .sort((a: any, b: any) => ((a.jahr || 0) * 100 + (a.kw || 0)) - ((b.jahr || 0) * 100 + (b.kw || 0)) || String(a.nr).localeCompare(String(b.nr), "de", { numeric: true }));
  const firma = settings.monteurName || "JD Brüder GbR";
  const text = `Guten Morgen,

bitte prüfen Sie heute in unserer Auftragsliste, welche Aufträge fertig produziert und abholbereit sind, und tippen Sie dort bei diesen Aufträgen auf „Abholbereit“ (mit Ihrem Namen bestätigen).

Zur Auftragsliste: ${APP_URL}

${offen.length ? `Noch offen (${offen.length}):\n${offen.map((o: any) => `- ${o.nr}${o.bauvorhaben ? " – " + o.bauvorhaben : ""}${o.kw ? ` (KW ${o.kw})` : ""}`).join("\n")}` : "Aktuell sind alle Aufträge als abholbereit gemeldet. Vielen Dank!"}

Vielen Dank!

Mit freundlichen Grüßen
${firma}`;
  const betreff = `Bitte prüfen: abholbereite Aufträge für ${firma} – ${new Date().toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" })}`;
  await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: an, subject: betreff, body: text }) }) });
  if (!testAn) await updDoc(db, "einstellungen", "allgemein", { metaErinnerung: { ...e, zuletzt: jetzt.datum, zuletztAm: Date.now(), zuletztAn: an.length, zuletztOffen: offen.length } });
  return { gesendet: true, an, offen: offen.length };
}

// ---------- Neue Aufträge: automatisch beim Bauleiter nachfragen (montagefertig? welche KW, gern auch welcher Tag?) ----------
// Nur Aufträge, die nach dem Einschalten neu reingekommen sind; geht erst raus, wenn eine Bauleiter-Mail aus den Unterlagen bekannt ist.
const AUTO_MAX = 5, AUTO_TAGE = 21;
function bauleiterAdresse(o: any) {
  const ok = (m: any) => { const x = String(m || "").trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) && !/@meta\.(de|lu|com)$|jd[.\-]?brueder/.test(x) ? x : ""; };
  if (ok(o.bauleiterMail)) return { an: ok(o.bauleiterMail), name: String(o.bauleiterName || "") };
  const k = (o.dokInfo?.kontakte || []).find((k: any) => ok(k.mail) && /bauleit|ansprech|projektleit|objektleit|polier/i.test(k.rolle || ""));
  return k ? { an: ok(k.mail), name: String(k.name || "") } : null;
}
function autoTerminText(o: any, name: string, link: string, s: any, kw: any = null) {
  const tel = s.firmenTelefon || "02684 9572269", firma = s.monteurName || "JD Brüder GbR";
  const adr = o.adresse || [o.bauvorhaben, o.plzOrt].filter(Boolean).join(", ");
  return [name ? `Guten Tag ${name},` : "Guten Tag,", "",
    "wir freuen uns sehr: Die Firma meta Trennwandanlagen hat uns die Auftragsbestätigung für die Montage der WC-Trennwände in Ihrem Bauvorhaben geschickt. Vielen Dank schon jetzt für die Zusammenarbeit!", "",
    o.bauvorhaben ? `Bauvorhaben: ${o.bauvorhaben}` : null, adr ? `Baustelle: ${adr}` : null, o.kabinen && o.kabinen !== "0" ? `Umfang: ${o.kabinen} Kabinen` : null,
    `meta-Auftrag: ${o.nr}${o.vorgang ? ` (Vorgang ${o.vorgang})` : ""}`, "",
    "Damit auf der Baustelle alles reibungslos klappt, möchten wir den Termin gern kurz mit Ihnen abgleichen:", "",
    kw ? `• Laut Auftragsbestätigung ist die Montage für ${kw.text} vorgesehen. Passt Ihnen das – oder sollen wir lieber in einer anderen Woche kommen?`
       : "• In welcher Kalenderwoche dürfen wir zu Ihnen kommen?",
    "• An welchen Wochentagen können wir kommen – gern auch samstags? Und wäre zur Not auch die Woche danach möglich?",
    "• Ist die Baustelle bis dahin montagebereit (Fliesen verlegt, Wände und Böden fertig, Räume frei zugänglich)?", "",
    "Am einfachsten bestätigen Sie mit einem Klick hier:", link, "",
    `Natürlich können Sie auch einfach auf diese Mail antworten oder uns anrufen unter ${tel} – wir sind gern für Sie da.`, "",
    "Wir freuen uns auf Ihre kurze Rückmeldung und auf eine gute Zusammenarbeit!", "",
    "Herzliche Grüße", `Ihr Team von ${firma}`, `Tel. ${tel}`].filter((x) => x !== null).join("\n");
}
async function autoTerminAnfragen(db: any) {
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const e = s.autoTermin || {};
  if (!e.aktiv || !e.ab) return { gesendet: 0, grund: "ausgeschaltet" };
  const orders = await getCol(db, "auftraege");
  const frist = Date.now() - AUTO_TAGE * 86400000;
  const offen = Object.entries(orders).filter(([, o]: any) => o && !o.storniert && !o.abschluss && !o.terminAnfrage && !o.autoTermin && o.terminStatus !== "fest" && !o.termin
    && (o.erstelltAm || 0) >= Math.max(+e.ab, frist) && !o.test && !/^TEST/i.test(String(o.nr || "")));
  const log: string[] = []; let gesendet = 0, ohneMail = 0;
  for (const [id, o] of offen as [string, any][]) {
    if (gesendet >= AUTO_MAX) break;
    const adr = bauleiterAdresse(o); if (!adr) { ohneMail++; continue; }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => (b % 36).toString(36)).join("").slice(0, 32);
    const link = APP_URL + "termin.html?t=" + token, am = Date.now();
    // Woche aus der Auftragsbestätigung (wenn noch nicht vorbei) als Vorschlag – der Bauleiter bestätigt oder nennt eine andere
    const jetztKw = isoKw(new Date()), kwVorschlag = o.kw && o.jahr && (+o.jahr * 100 + +o.kw) > (jetztKw.jahr * 100 + jetztKw.kw) ? kwInfo(`${o.jahr}-${o.kw}`) : null;
    const kws = kwVorschlag ? [kwVorschlag.key] : [];
    const ta = { token, an: adr.an, am, vorschlaege: [], art: "kw", kws, status: "offen", antwort: null, auto: true };
    // erst im Auftrag vermerken (verhindert doppelte Mails), dann senden
    await updDoc(db, "auftraege", id, { autoTermin: { am, an: adr.an, status: "senden" }, terminAnfrage: ta });
    try {
      await setDoc(db, "terminanfragen", token, { auftragId: id, an: adr.an, am, von: "auto", vonMail: s.kalenderEmail || "", vorschlaege: [], art: "kw", kws, status: "offen", auto: true });
      const betreff = `Montage Ihrer WC-Trennwände – ${o.bauvorhaben || o.plzOrt || ""} (meta-Auftrag ${o.nr}): kurze Terminabstimmung`;
      await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: [adr.an], subject: betreff, body: autoTerminText(o, adr.name, link, s, kwVorschlag) }) }) });
      await updDoc(db, "auftraege", id, { autoTermin: { am, an: adr.an, status: "gesendet" } });
      gesendet++; log.push(`📧 ${o.nr}: Terminanfrage an ${adr.an}`);
    } catch (err: any) {
      await updDoc(db, "auftraege", id, { autoTermin: { am, an: adr.an, status: "fehler", fehler: String(err?.message || err).slice(0, 200) }, terminAnfrage: null }).catch(() => {});
      log.push(`⚠ ${o.nr}: Terminanfrage nicht gesendet – ${err?.message || err}`);
    }
  }
  if (gesendet) await updDoc(db, "einstellungen", "allgemein", { autoTermin: { ...e, zuletztAm: Date.now(), zuletztAnzahl: gesendet } });
  return { gesendet, ohneMail, log };
}

async function suche(q: string, anzahl: number) {
  const list = await gmail(`threads?q=${encodeURIComponent(q)}&maxResults=${anzahl}`);
  const out = [];
  for (const t of list.threads || []) {
    const th = await gmail(`threads/${t.id}?format=full`);
    for (const raw of th.messages || []) {
      const m = message(raw);
      const html = (m.htmlBody || "").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<\/(td|th)>/gi, " | ").replace(/<\/(tr|p|div)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
      out.push({ datum: m.date, von: m.sender, betreff: m.subject, text: (m.plaintextBody || "").slice(0, 1500), html: html.slice(0, 3000), anhaenge: m.attachments.map((a: any) => a.filename) });
    }
  }
  return { postfach: (await gmail("profile")).emailAddress, anzahl: out.length, mails: out };
}

// ---------- Datenbank-Helfer (Tabelle docs: col/id/data) ----------
async function getDoc(db: any, col: string, id: string) {
  const { data } = await db.from("docs").select("data").eq("col", col).eq("id", id).maybeSingle();
  return data?.data ?? null;
}
async function getCol(db: any, col: string) {
  const out: Record<string, any> = {}; let from = 0;
  for (;;) {
    const { data, error } = await db.from("docs").select("id,data").eq("col", col).range(from, from + 999);
    if (error) throw error;
    (data || []).forEach((r: any) => (out[r.id] = r.data));
    if (!data || data.length < 1000) return out;
    from += 1000;
  }
}
async function setDoc(db: any, col: string, id: string, data: any) {
  const { error } = await db.from("docs").upsert({ col, id, data, updated_at: new Date().toISOString() });
  if (error) throw error;
}
async function updDoc(db: any, col: string, id: string, patch: any) {
  const { error } = await db.rpc("doc_update", { p_col: col, p_id: id, p_patch: { ...patch, geaendertAm: Date.now() } });
  if (error) throw error;
}

// ---------- Abruf ----------
async function abruf(db: any, quelle: string, nachholen = "", opt: { abfrage?: string; nurBestehende?: boolean } = {}) {
  const start = Date.now();
  const log: string[] = [];
  const zeit = () => Date.now() - start > MAX_LAUFZEIT;

  const st = (await getDoc(db, "mails", "status")) || {};
  st.threads = st.threads || {}; st.msgs = st.msgs || {}; st.erg = st.erg || {};
  if (st.lauf && Date.now() - st.lauf < SPERRE && quelle === "zeitplan") return { log: ["Läuft gerade schon – übersprungen."], uebersprungen: true };
  await updDoc(db, "mails", "status", { lauf: Date.now() });

  const settings = (await getDoc(db, "einstellungen", "allgemein")) || {};
  // Beim Nachholen werden die gefundenen Mails erneut ausgewertet, auch wenn sie schon gelesen wurden
  const query = opt.abfrage || nachholen || settings.gmailQuery || DEFAULT_QUERY;
  const orders = await getCol(db, "auftraege");
  const fin = await getCol(db, "finanzen");
  const z: any = { neu: 0, aktualisiert: 0, abrechnungen: 0, dateien: 0, gelesen: 0, fehler: 0, storniert: 0 };
  let weitere = false;
  let postfach = "";
  // Ein Verlauf gilt erst als erledigt, wenn alle seine Nachrichten verarbeitet sind
  const offen: { id: string; historyId: string; ids: string[] }[] = [];
  const verlaeufeAbhaken = () => { for (const t of offen) if (t.ids.every((i) => st.msgs[i])) st.threads[t.id] = t.historyId || true; };

  try {
    // Gelesen wird nur das mit der App verbundene Postfach (jd.brueder.meta@gmail.com)
    postfach = (await gmail("profile")).emailAddress || "";
    log.push(`Postfach: ${postfach}`);
    // 1. Mail-Verläufe suchen (alle Seiten)
    const threads: any[] = []; let pageToken = "";
    do {
      const list = await gmail(`threads?q=${encodeURIComponent(query)}&maxResults=100${pageToken ? "&pageToken=" + pageToken : ""}`);
      threads.push(...(list.threads || []));
      pageToken = list.nextPageToken || "";
    } while (pageToken && threads.length < 500);
    log.push(`${threads.length} Mail-Verläufe gefunden (${query}).`);

    // 2. Neue Nachrichten einsammeln – älteste zuerst, damit neuere Infos gewinnen
    const neu: any[] = [];
    for (const t of threads.reverse()) {
      if (zeit() || neu.length >= MAX_NACHRICHTEN) { weitere = true; break; }
      if (!nachholen && !opt.nurBestehende && st.threads[t.id] && t.historyId && st.threads[t.id] === t.historyId) continue;
      const th = await gmail(`threads/${t.id}?format=full`);
      const ids = (th.messages || []).map((r: any) => r.id);
      for (const raw of th.messages || []) {
        if (opt.nurBestehende) {
          // Ergänzen: nur Zusagen/Dispo-Mails, die hierbei noch nicht vollständig übernommen wurden
          if (st.erg[raw.id]) continue;
          const mm = message(raw); const t0 = art(mm);
          if (istEigenerBericht(mm) || (vonMeta(mm) && (t0 === "zusage" || t0 === "dispo" || t0 === "abrechnung"))) neu.push(mm); else st.erg[raw.id] = 1;
        } else if (nachholen || !st.msgs[raw.id]) neu.push(message(raw));
      }
      offen.push({ id: t.id, historyId: th.historyId || t.historyId, ids });
    }
    neu.sort((a, b) => +new Date(a.date) - +new Date(b.date));
    log.push(`${neu.length} neue Nachrichten.`);

    // 3. Verarbeiten
    const lesen = new Set<string>(); // Aufträge, deren Unterlagen Claude lesen soll
    for (const m of neu) {
      if (zeit()) { weitere = true; break; }
      if (opt.nurBestehende) st.erg[m.id] = 1;
      try {
        // Eigener Montagebericht an meta (auch direkt aus Gmail gesendet) → Auftrag ist erledigt
        if (istEigenerBericht(m)) {
          const nr = nrAusMail(m); const id = nr ? findeAuftrag(orders, nr) : null;
          if (id && orders[id].berichtStatus !== "gesendet") {
            const d0 = +new Date(m.date);
            const p: any = { berichtStatus: "gesendet", berichtGesendetAm: d0, berichtAn: "montagebericht@meta.de", berichtQuelle: "mail" };
            if (!orders[id].abschluss) p.abschluss = { typ: "ok", am: d0, by: null, quelle: "mail" };
            await updDoc(db, "auftraege", id, p); Object.assign(orders[id], p); z.aktualisiert++;
            log.push(`📤 Montagebericht gesendet: Auftrag ${orders[id].nr} → erledigt`);
          }
          st.msgs[m.id] = 1; continue;
        }
        if (!vonMeta(m)) { st.msgs[m.id] = 1; continue; }
        const typ = art(m);
        const d = +new Date(m.date);
        // Ergänzen: nur Montagezusagen und Unterlagen der Disposition (ältere Übersichten würden neuere Angaben überschreiben)
        if (opt.nurBestehende && typ !== "zusage" && typ !== "dispo" && typ !== "abrechnung") { st.msgs[m.id] = 1; continue; }
        if (typ === "uebersicht") {
          const rows = parseUebersicht(m, parseHTML);
          log.push(`📋 Wochenübersicht ${new Date(m.date).toLocaleDateString("de-DE")}: ${rows.length} Aufträge`);
          for (const r of rows) {
            const id = idOf(r.nr); const ex = orders[id];
            if (!ex) {
              const doc = { ...r, terminStatus: "zu_terminieren", prodStatus: /nicht/i.test(r.versand) ? "in_produktion" : "abholbereit", erstelltAm: Date.now(), quelle: "mail", uebersichtAm: d };
              await setDoc(db, "auftraege", id, doc); orders[id] = doc; z.neu++;
            } else {
              const p: any = {};
              const halten = kwSchutz(ex, r.kw, r.jahr, d, p);
              ["vorgang", "bauvorhaben", "plzOrt", "kabinen", "versand", ...(halten ? [] : ["kw", "jahr"])].forEach((k) => { if (r[k] && r[k] !== ex[k]) p[k] = r[k]; });
              if (p.versand && !/nicht/i.test(p.versand) && (!ex.prodStatus || ["offen", "in_produktion", "produziert"].includes(ex.prodStatus))) p.prodStatus = "abholbereit";
              if (Object.keys(p).length) { await updDoc(db, "auftraege", id, { ...p, uebersichtAm: d }); Object.assign(ex, p); z.aktualisiert++; }
            }
          }
        } else if (typ === "zusage") {
          const zs = parseZusage(m);
          if (zs) {
            const id = findeAuftrag(orders, zs.nr) || idOf(zs.nr);
            const data: any = { kw: zs.kw, jahr: zs.jahr, zusage: true, abholung: zs.abholung, zusageMail: { msgId: m.id, viewUrl: m.viewUrl || "", am: d } };
            if (zs.kabinen) data.kabinen = zs.kabinen;
            if (orders[id] && kwSchutz(orders[id], zs.kw, zs.jahr, d, data)) { delete data.kw; delete data.jahr; }
            // neue Montagezusage nach einem Widerruf/Storno: Auftrag ist wieder aktiv
            if (orders[id]?.storniert && (orders[id].storniert.am || 0) < d) { data.storniert = null; data.stornoAufgehobenAm = d; }
            if (!orders[id] && opt.nurBestehende) { st.msgs[m.id] = 1; continue; }
            if (!orders[id]) { const doc = { nr: zs.nr, ...data, terminStatus: "zu_terminieren", prodStatus: "in_produktion", erstelltAm: Date.now(), quelle: "mail" }; await setDoc(db, "auftraege", id, doc); orders[id] = doc; z.neu++; }
            else if (!((orders[id].zusageMail?.am || 0) > d)) { await updDoc(db, "auftraege", id, data); Object.assign(orders[id], data); z.aktualisiert++; }
            const n = await anhaenge(db, m, id, log, z);
            if (n) lesen.add(id);
            log.push(`✅ Montagezusage ${zs.nr} für KW ${zs.kw}${n ? ` – ${n} Unterlage(n)` : ""}`);
          }
        } else if (typ === "abrechnung") {
          const a = parseAbrechnung(m, parseHTML);
          if (a.nr && a.summe) {
            const id = findeAuftrag(orders, a.nr) || idOf(a.nr); const ex = fin[id];
            if (!orders[id] && opt.nurBestehende && !mitAbgerechnet(a.nr, a.bemerkung, orders).length) { st.msgs[m.id] = 1; continue; }
            // Nur die Sichtabnahme wurde vergütet: eigener Eintrag, der Auftrag gilt dadurch NICHT als abgerechnet
            if (istAbnahmeVerguetung(a)) {
              const fid = id + "~abnahme"; const exA = fin[fid];
              if (!exA || (exA.datum || 0) <= d) {
                const doc = { nr: a.nr, auftragId: id, art: "abnahme", kunde: kundeAusAbrechnung(a), bauvorhaben: a.bv, summe: a.summe, positionen: a.positionen, bemerkung: a.bemerkung, datum: d, mailId: m.id, rechnungStatus: exA?.rechnungStatus || "offen", rechnungsNr: exA?.rechnungsNr || "", quelle: "mail" };
                await setDoc(db, "finanzen", fid, doc); fin[fid] = doc;
                if (!exA) await pushAbrechnung(db, id, doc);
              }
              if (orders[id]) { const p = { abnahmeVerguetet: { summe: a.summe, am: d } }; await updDoc(db, "auftraege", id, p); Object.assign(orders[id], p); z.aktualisiert++; }
              z.abrechnungen++; log.push(`💶 Sichtabnahme vergütet ${a.nr}: ${a.summe.toFixed(2)} € (keine Montage-Abrechnung)`);
              st.msgs[m.id] = 1; continue;
            }
            // Abrechnung nur für andere Aufträge (Bemerkung nennt z. B. „R-47197/R-47143“, nicht die eigene Nummer):
            // Geld gehört zu den genannten Aufträgen, der Auftrag selbst ist dadurch NICHT abgerechnet
            const mit = mitAbgerechnet(a.nr, a.bemerkung, orders);
            if (mit.length && !mit.includes(id) && /\d{4,6}/.test(String(a.bemerkung || ""))) {
              const fid = id + "~fuer"; const exF = fin[fid];
              if (!exF || (exF.datum || 0) <= d) {
                const doc = { nr: a.nr, auftragId: id, art: "andere", kunde: kundeAusAbrechnung(a), fuer: mit.map((r) => orders[r].nr || r), bauvorhaben: a.bv, summe: a.summe, positionen: a.positionen, bemerkung: a.bemerkung, datum: d, mailId: m.id, rechnungStatus: exF?.rechnungStatus || "offen", rechnungsNr: exF?.rechnungsNr || "", quelle: "mail" };
                await setDoc(db, "finanzen", fid, doc); fin[fid] = doc;
                if (!exF) await pushAbrechnung(db, id, doc);
              }
              for (const rid of mit) {
                if (orders[rid].abgerechnet) continue;
                const p = { abgerechnet: true, abgerechnetMit: a.nr, abgerechnetAm: d };
                await updDoc(db, "auftraege", rid, p); Object.assign(orders[rid], p); z.aktualisiert++;
                log.push(`💶 ${orders[rid].nr} ist in der Abrechnung ${a.nr} enthalten → erledigt`);
              }
              z.abrechnungen++; log.push(`💶 Abrechnung ${a.nr} (für ${mit.map((r) => orders[r].nr || r).join(", ")}): ${a.summe.toFixed(2)} €`);
              st.msgs[m.id] = 1; continue;
            }
            // Rechnung schon in Arbeit oder Nachtrag: nicht überschreiben, sondern als Korrektur zum Annehmen vorlegen
            const nachtrag = /nachtrag/i.test(a.bemerkung || "");
            if (ex && ex.mailId !== m.id && (ex.datum || 0) < d && (nachtrag || !["offen", undefined, ""].includes(ex.rechnungStatus))) {
              if ((ex.korrektur?.am || 0) < d) {
                const k = { mailId: m.id, threadId: m.threadId, am: d, von: m.sender, betreff: m.subject, text: a.bemerkung || "", art: nachtrag ? "nachtrag" : "neu", alt: ex.summe, summe: nachtrag ? rund(ex.summe + a.summe) : a.summe,
                  positionen: nachtrag ? [...(ex.positionen || []), ...a.positionen] : a.positionen, zusatz: nachtrag ? a.positionen : null, status: "neu" };
                await updDoc(db, "finanzen", id, { korrektur: k }); ex.korrektur = k; await pushKorrektur(db, id, ex);
              }
              z.abrechnungen++; log.push(`💶 ${nachtrag ? "Nachtrag" : "Neue Abrechnung"} ${a.nr}: ${a.summe.toFixed(2)} € – wartet auf „Annehmen“`);
              st.msgs[m.id] = 1; continue;
            }
            if (!ex || (ex.datum || 0) <= d) {
              // Beanstandete Abrechnung wird durch die neue (korrigierte) ersetzt – alter Betrag bleibt zum Vergleich
              const korr = ex && (ex.datum || 0) < d && (ex.beanstandet || Math.abs((ex.summe || 0) - a.summe) > 0.01) ? { korrigiertAus: { summe: ex.summe, datum: ex.datum, beanstandet: ex.beanstandet || null, positionen: ex.positionen || [] } } : {};
              const doc = { ...korr, ...(ex?.lexId ? { lexId: ex.lexId, lexAm: ex.lexAm } : {}), nr: a.nr, kunde: kundeAusAbrechnung(a), bauvorhaben: a.bv, summe: a.summe, positionen: a.positionen, bemerkung: a.bemerkung, datum: d, mailId: m.id, rechnungStatus: ex?.rechnungStatus || "offen", rechnungsNr: ex?.rechnungsNr || "", quelle: "mail" };
              await setDoc(db, "finanzen", id, doc); fin[id] = doc;
              if (!ex || (korr as any).korrigiertAus) await pushAbrechnung(db, id, doc);
            }
            if (!orders[id]) { const bv = splitBV(a.bv); const doc = { nr: a.nr, bauvorhaben: bv.bauvorhaben, plzOrt: bv.plzOrt, terminStatus: "fest", prodStatus: "abholbereit", erstelltAm: Date.now(), quelle: "mail", abgerechnet: true, abschluss: { typ: "ok", am: d, by: null }, berichtStatus: "gesendet", berichtGesendetAm: d }; await setDoc(db, "auftraege", id, doc); orders[id] = doc; }
            else if (!orders[id].abgerechnet) await updDoc(db, "auftraege", id, { abgerechnet: true });
            // In der Bemerkung genannte Aufträge sind mit abgerechnet (z. B. „/1 + /2 + /3 + 5 kompett“)
            for (const rid of mitAbgerechnet(a.nr, a.bemerkung, orders)) {
              if (rid === id || orders[rid].abgerechnet) continue;
              const p = { abgerechnet: true, abgerechnetMit: a.nr, abgerechnetAm: d };
              await updDoc(db, "auftraege", rid, p); Object.assign(orders[rid], p); z.aktualisiert++;
              log.push(`💶 ${orders[rid].nr} ist in der Abrechnung ${a.nr} enthalten → erledigt`);
            }
            z.abrechnungen++; log.push(`💶 Abrechnung ${a.nr}: ${a.summe.toFixed(2)} €`);
          } else if (a.nr) log.push(`⚠ Abrechnung ${a.nr}: Summe nicht lesbar`);
        } else if (typ === "storno") {
          // Auftrag wurde von meta storniert: kennzeichnen (bleibt sichtbar unter „Storniert“)
          const nr = nrAusMail(m);
          if (!nr) { log.push(`⚠ Storno-Mail „${cleanSubject(m.subject)}“ ohne Auftragsnummer – bitte von Hand markieren`); }
          else {
            const id = findeAuftrag(orders, nr) || idOf(nr);
            const grund = eigenerText(m).replace(/^\s*Sehr geehrte[^\n]*\n/i, "").replace(/\s+\n/g, "\n").trim().slice(0, 600);
            const storniert = { am: d, quelle: "mail", betreff: cleanSubject(m.subject), grund, mailId: m.id, widerruf: /Widerruf/i.test(m.subject || "") };
            // Gibt es schon eine neuere Montagezusage? Dann ist der Widerruf überholt.
            if (orders[id] && (orders[id].zusageMail?.am || 0) > d) {
              log.push(`↩ Widerruf ${orders[id].nr || nr} übersprungen – danach kam eine neue Montagezusage`);
            } else {
              if (!orders[id]) { const doc = { nr, storniert, terminStatus: "zu_terminieren", prodStatus: "offen", erstelltAm: Date.now(), quelle: "mail-storno" }; await setDoc(db, "auftraege", id, doc); orders[id] = doc; z.neu++; }
              else if (!orders[id].storniert) { await updDoc(db, "auftraege", id, { storniert }); orders[id].storniert = storniert; z.aktualisiert++; }
              z.storniert = (z.storniert || 0) + 1;
              log.push(`❌ Storniert: Auftrag ${orders[id].nr || nr}`);
            }
          }
        } else if (typ === "dispo") {
          // Reklamation abgerechnet: meta schickt im Verlauf „R 47006“ die Aufstellung (Bild) oder den Betrag → erledigt
          const rk = reklaAufstellung(m);
          if (rk) {
            const id = findeAuftrag(orders, rk.nr);
            if (id) {
              if (!orders[id].abgerechnet) {
                const p = { abgerechnet: true, abgerechnetMit: "Aufstellung von meta", abgerechnetAm: d };
                await updDoc(db, "auftraege", id, p); Object.assign(orders[id], p); z.aktualisiert++;
                log.push(`💶 Reklamation ${orders[id].nr}: Aufstellung von meta → erledigt`);
              }
              const ex = fin[id];
              if (rk.summe && (!ex || (ex.datum || 0) <= d)) {
                const doc = { nr: orders[id].nr || rk.nr, bauvorhaben: orders[id].bauvorhaben || "", summe: rk.summe, positionen: [], bemerkung: "Aufstellung von meta per Mail", datum: d, mailId: m.id, rechnungStatus: ex?.rechnungStatus || "offen", rechnungsNr: ex?.rechnungsNr || "", quelle: "mail" };
                await setDoc(db, "finanzen", id, doc); fin[id] = doc; z.abrechnungen++;
                if (!ex) await pushAbrechnung(db, id, doc); // Reklamation abgerechnet → auch hier Freigabe für die Rechnung erfragen
              }
            }
            st.msgs[m.id] = 1; continue;
          }
          // Disposition: z. B. „Auftrag Nr. 16872“ oder „15845 KW 18“ mit Dokumente.pdf
          const att = unterlagen(m);
          if (!att.length) { st.msgs[m.id] = 1; continue; }
          const nr = nrAusMail(m);
          let id = nr ? findeAuftrag(orders, nr) || idOf(nr) : "";
          if (!id && opt.nurBestehende) { st.msgs[m.id] = 1; continue; }
          if (!id) {
            // Nummer steht nur in den Unterlagen: Claude liest sie vom Deckblatt
            const res = await deckblatt(m, att, log);
            const fnr = String(res?.fertigungsNr || "").trim();
            if (!fnr) { log.push(`⚠ „${cleanSubject(m.subject)}“: keine Auftragsnummer gefunden – bitte von Hand zuordnen`); st.msgs[m.id] = 1; continue; }
            id = findeAuftrag(orders, fnr) || idOf(fnr);
            if (!orders[id]) { const doc = { nr: fnr, terminStatus: "zu_terminieren", prodStatus: "offen", erstelltAm: Date.now(), quelle: "mail-dispo", anfrageAm: d, anfrageBetreff: cleanSubject(m.subject) }; await setDoc(db, "auftraege", id, doc); orders[id] = doc; z.neu++; }
            await deckblattUebernehmen(db, id, orders[id], res); z.gelesen++;
            await anhaenge(db, m, id, log, z);
          } else {
            const kw = kwAusMail(m);
            if (!orders[id] && opt.nurBestehende) { st.msgs[m.id] = 1; continue; }
            if (!orders[id]) {
              const doc: any = { nr, terminStatus: "zu_terminieren", prodStatus: "offen", erstelltAm: Date.now(), quelle: "mail-dispo", anfrageAm: d, anfrageBetreff: cleanSubject(m.subject) };
              if (kw) Object.assign(doc, kw);
              await setDoc(db, "auftraege", id, doc); orders[id] = doc; z.neu++;
              log.push(`📨 Neue Anfrage von meta: Auftrag ${nr}${kw ? ` (KW ${kw.kw})` : ""}`);
            } else if (kw && !orders[id].kw) { await updDoc(db, "auftraege", id, kw); Object.assign(orders[id], kw); z.aktualisiert++; }
            const n = await anhaenge(db, m, id, log, z);
            if (n) { lesen.add(id); log.push(`📎 ${n} Unterlage(n) zu Auftrag ${orders[id].nr || nr}`); }
          }
        }
        st.msgs[m.id] = 1;
      } catch (e: any) {
        // Dateigrenze erreicht: Mail NICHT abhaken, im nächsten Lauf weiter (schon gespeicherte Anhänge werden erkannt)
        // … ebenso, wenn Google das Minuten-Kontingent für Gmail erreicht hat
        if (e.voll || /quota exceeded|rate ?limit|too many requests/i.test(String(e.message || e))) {
          if (!e.voll) log.push(`⏳ Gmail-Kontingent erreicht – „${m.subject}“ kommt im nächsten Lauf`);
          delete st.msgs[m.id]; delete st.erg[m.id]; weitere = true; break;
        }
        z.fehler++; log.push(`⚠ Fehler bei „${m.subject}“: ${e.message || e}`);
        if (e.code === "server_not_connected" || e.code === "needs_reauth") throw e;
      }
      verlaeufeAbhaken();
      await updDoc(db, "mails", "status", { threads: st.threads, msgs: st.msgs, erg: st.erg, lauf: Date.now() });
    }

    // 4. Deckblatt lesen: neue Unterlagen → leere Felder im Auftrag füllen
    for (const id of lesen) {
      if (zeit()) { weitere = true; break; }
      try {
        const n = await deckblattAusGespeicherten(db, id, orders[id], log);
        if (n >= 0) z.gelesen++;
      } catch (e: any) { log.push(`⚠ Deckblatt ${orders[id]?.nr}: ${e.message || e}`); }
    }
  } finally {
    verlaeufeAbhaken();
    const ergebnis = { am: Date.now(), quelle, postfach, ...z, weitere };
    await updDoc(db, "mails", "status", { threads: st.threads, msgs: st.msgs, erg: st.erg, lauf: null, letzterLauf: ergebnis });
    await updDoc(db, "einstellungen", "allgemein", { letzterAbruf: Date.now(), autoAbruf: ergebnis });
  }
  log.push(`\nFertig: ${z.neu} neu, ${z.aktualisiert} aktualisiert, ${z.abrechnungen} Abrechnungen, ${z.dateien} Unterlagen gespeichert, ${z.gelesen} Deckblätter gelesen.${weitere ? " Weitere Mails folgen beim nächsten Abruf." : ""}`);
  return { log, ...z, weitere };
}

// ---------- Rechnung eines Subunternehmers kommt ins meta-Postfach → beim Auftrag vermerken, Chefs benachrichtigen ----------
let subAdrCache: Record<string, string> | null = null;
async function subAdressen(db: any) { // E-Mail → uid aller Subunternehmer
  if (subAdrCache) return subAdrCache; const m: Record<string, string> = {};
  const rollen = (await getDoc(db, "einstellungen", "rollen")) || {};
  for (const [uid, r] of Object.entries(rollen.map || {})) { if (r !== "sub") continue;
    try { const { data } = await db.auth.admin.getUserById(uid); const e = String(data?.user?.email || "").toLowerCase(); if (e) m[e] = uid; } catch (_) { /* weiter */ } }
  return (subAdrCache = m);
}
async function subRechnungMerken(db: any, id: string, m: any, orders: any) {
  const pdf = (m.attachments || []).filter((a: any) => a.id && /pdf/i.test(typVon(a)));
  if (!pdf.length) return false;
  const kopf = [m.subject || "", ...pdf.map((a: any) => a.filename || "")].join(" ");
  if (!/rechnung|invoice|gutschrift|abrechnung/i.test(kopf)) return false;
  const mail = (String(m.sender || "").match(/[\w.+-]+@[\w.-]+\.\w+/) || [""])[0].toLowerCase();
  const uid = (await subAdressen(db))[mail]; if (!uid) return false;
  const text = kopf + " " + String(m.plaintextBody || textAusHtml(m.htmlBody) || "").slice(0, 4000);
  let ids = Object.entries(orders || {}).filter(([, o]: any) => o?.nr && !o.storniert && (text.includes(o.nr) || text.includes(String(o.nr).replace("/", "-")))).map(([k]) => k);
  if (!ids.length && id) ids = [id];
  if (!ids.length) return false;
  const nrs: string[] = [];
  for (const oid of ids) {
    const o = await getDoc(db, "auftraege", oid); if (!o) continue;
    if (o.subRechnung?.[uid]?.msgId === m.id) continue;
    await updDoc(db, "auftraege", oid, { subRechnung: { ...(o.subRechnung || {}), [uid]: { am: Date.now(), datum: Date.parse(m.date) || Date.now(), msgId: m.id, threadId: m.threadId, betreff: String(m.subject || "").slice(0, 200), dateien: pdf.map((a: any) => a.filename || "Rechnung.pdf"), von: mail } } });
    nrs.push(o.nr || oid);
  }
  if (nrs.length) await pushSenden(db, await chefIds(db), { titel: `🧾 Rechnung vom Subunternehmer`, text: `${String(m.sender || mail).replace(/<.*>/, "").trim() || mail} · Auftrag ${nrs.join(", ")} – bitte prüfen und bezahlen`, url: "#buch" });
  return nrs.length > 0;
}

// ---------- Sichtabnahme kommt unterschrieben zurück → sofort an meta weiterleiten (vom meta-Postfach) ----------
const abnahmeDateien = (m: any) => { const l = (m.attachments || []).filter((a: any) => a.id && (/pdf/i.test(typVon(a)) || (/^image\//i.test(a.mimeType || "") && (a.size || 0) > 40000)) && !/^image0\d\d\./i.test(a.filename || "") && !/logo|banner|signatur|img_(fb|yt|in|it|pin)_/i.test(a.filename || ""));
  return l.filter((a: any) => /pdf/i.test(typVon(a))); }; // nur PDFs: Bilder sind oft Logos, Signaturen oder Abwesenheitsnotizen
const istAbnahmeMail = (m: any, o: any) => !!o && ((o.abnahmeAnfrage?.threadId && o.abnahmeAnfrage.threadId === m.threadId) || /Zustandsfeststellung|Sichtabnahme|Bitte um Ihre Unterschrift|gegengezeichnet/i.test(m.subject || ""));
async function abnahmeWeiterleiten(db: any, id: string, m: any) {
  const o = await getDoc(db, "auftraege", id); if (!o || !istAbnahmeMail(m, o)) return false;
  if (/jd\.brueder\.meta@|@meta\.de/i.test(m.sender || "")) return false; // eigene Mails und Mails von meta nicht
  if ((o.abnahmeMail?.msgIds || []).includes(m.id)) return false;
  if (o.unterschrift || o.abnahmeDatei || o.abnahmePapier || o.abnahmeMail?.weitergeleitetAm) return false; // schon erledigt oder schon an meta weitergeleitet
  const dateien = abnahmeDateien(m); if (!dateien.length) return false;
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const test = !!o.test || /^TEST/i.test(String(o.nr || ""));
  const an = test ? String(s.testEmail || "jd.brueder.meta@gmail.com") : String(s.berichtEmail || "Montagebericht@meta.de");
  const atts = [] as any[];
  for (const a of dateien) { const { b64 } = await laden(m, a); atts.push({ content: b64, filename: a.filename || `Sichtabnahme_${o.nr}.pdf`, mimeType: typVon(a) }); }
  const datum = new Date(Date.parse(m.date) || Date.now()).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
  const absender = String(m.sender || "").replace(/"/g, "").trim();
  const zeilen = [`Auftrag: ${o.nr}`, o.bauvorhaben ? `Bauvorhaben: ${o.bauvorhaben}` : "", `Baustelle: ${o.adresse || [o.strasse, o.plzOrt].filter(Boolean).join(", ") || o.plzOrt || ""}`,
    o.bauleiterName ? `Bauleiter: ${o.bauleiterName}` : "", `Unterschrieben zurück von: ${absender} am ${datum}`].filter((z) => !/:\s*$/.test(z));
  const betreff = `${o.nr} ${o.bauvorhaben || ""}`.trim() + " – Sichtabnahme unterschrieben";
  const text = `Guten Tag,\n\nanbei die unterschriebene Sichtabnahme (Zustandsfeststellung) zu dieser Baustelle:\n\n${zeilen.join("\n")}\n\nMit freundlichen Grüßen\n${s.monteurName || "JD Brüder GbR"}`;
  const r = await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: [an], subject: betreff, body: text, attachments: atts }) }) });
  const alt = o.abnahmeMail || {};
  await updDoc(db, "auftraege", id, { abnahmeMail: { am: Date.parse(m.date) || Date.now(), von: absender, threadId: m.threadId, msgIds: [...(alt.msgIds || []), m.id], dateien: atts.map((x) => x.filename),
    weitergeleitetAm: Date.now(), weitergeleitetAn: an, weiterMsgId: r.id || "" } });
  await pushSenden(db, await chefIds(db), { titel: `✍️ Sichtabnahme ${o.nr} unterschrieben zurück`, text: `Automatisch an ${an} weitergeleitet${o.bauvorhaben ? " · " + o.bauvorhaben : ""}`, url: APP_URL + "#a-" + encodeURIComponent(id) }).catch(() => {});
  return true;
}

// ---------- Anhänge ----------
async function laden(m: any, a: any) {
  const d = await gmail(`messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(a.id)}`);
  const b64 = b64urlToStd(d.data);
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, b64 };
}
const typVon = (a: any) => (/\.pdf$/i.test(a.filename || "") ? "application/pdf" : a.mimeType || "application/octet-stream");

/** Speichert die Unterlagen einer Mail im Auftrag (ohne Doppelte) */
async function anhaenge(db: any, m: any, auftragId: string, log: string[], z: any) {
  const att = unterlagen(m); if (!att.length) return 0;
  const { data: vorhanden } = await db.from("docs").select("data").eq("col", "fotos").eq("data->>auftragId", auftragId);
  const have = new Set((vorhanden || []).map((r: any) => r.data?.mailAtt).filter(Boolean));
  let n = 0;
  for (const a of att) {
    if (z.dateien >= MAX_DATEIEN) { const e: any = new Error("Dateigrenze für diesen Lauf erreicht"); e.voll = true; throw e; }
    const key = (a.filename || "") + "|" + m.id;
    if (have.has(key)) continue;
    const { bytes } = await laden(m, a);
    const assetId = crypto.randomUUID(); const typ = typVon(a);
    const { error } = await db.storage.from("assets").upload(assetId, bytes, { contentType: typ });
    if (error) throw error;
    await setDoc(db, "fotos", crypto.randomUUID(), { auftragId, kat: "unterlagen", assetId, name: a.filename || "", typ, mailAtt: key, mailId: m.id, am: Date.now(), von: null, quelle: "mail" });
    have.add(key); n++; z.dateien++;
  }
  return n;
}

// ---------- Claude liest das Deckblatt ----------
async function claudeLiest(blocks: any[], prompt = DECK_PROMPT) {
  if (!Deno.env.get("ANTHROPIC_API_KEY") || !blocks.length) return null;
  const client = new Anthropic();
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 12000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high" },
    system: "Du hilfst der Montage-App von JD Brüder. Antworte ausschließlich mit einem einzigen gültigen JSON-Objekt, ohne Erklärung und ohne Markdown. Felder, die du nicht sicher erkennst, lässt du leer statt zu raten.",
    messages: [{ role: "user", content: [...blocks, { type: "text", text: prompt }] }],
  } as any);
  const text = (res.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  const mm = text.match(/\{[\s\S]*\}/);
  return mm ? JSON.parse(mm[0]) : null;
}
const block = (typ: string, b64: string) =>
  typ === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
    : { type: "image", source: { type: "base64", media_type: typ, data: b64 } };

/** Direkt aus den Mail-Anhängen lesen (wenn die Auftragsnummer noch unbekannt ist) */
async function deckblatt(m: any, att: any[], log: string[]) {
  const blocks: any[] = []; let groesse = 0, nr = 0;
  for (const a of att.slice(0, 12)) {
    const { b64 } = await laden(m, a);
    if (groesse + b64.length > 24_000_000) break;
    groesse += b64.length; nr++; blocks.push({ type: "text", text: `Datei ${nr}: ${a.filename || "ohne Namen"}` }, block(typVon(a), b64));
  }
  try { return await claudeLiest(blocks); } catch (e: any) { log.push(`⚠ Deckblatt nicht gelesen: ${e.message || e}`); return null; }
}

/** Aus den gespeicherten Unterlagen eines Auftrags lesen – alle Dateien, notfalls in mehreren Paketen */
async function deckblattAusGespeicherten(db: any, id: string, o: any, log: string[]) {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return -1;
  const { data } = await db.from("docs").select("data").eq("col", "fotos").eq("data->>auftragId", id).eq("data->>kat", "unterlagen");
  const files = (data || []).map((r: any) => r.data).filter((f: any) => /pdf|image/.test(f.typ || ""))
    .sort((a: any, b: any) => ((/pdf/.test(b.typ) ? 1 : 0) - (/pdf/.test(a.typ) ? 1 : 0)) || (a.am || 0) - (b.am || 0)).slice(0, 16);
  const pakete: any[][] = [[]]; let groesse = 0, nr = 0;
  for (const f of files) {
    const { data: blob } = await db.storage.from("assets").download(f.assetId);
    if (!blob) continue;
    const u8 = new Uint8Array(await blob.arrayBuffer()); let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    const b64 = btoa(s);
    if (b64.length > 24_000_000) { log.push(`⚠ ${f.name || "Datei"} ist zu groß zum Auslesen`); continue; }
    if (groesse + b64.length > 24_000_000) { pakete.push([]); groesse = 0; }
    groesse += b64.length; nr++;
    pakete[pakete.length - 1].push({ type: "text", text: `Datei ${nr}: ${f.name || "ohne Namen"}` }, block(f.typ, b64));
  }
  let res: any = null;
  for (const p of pakete.filter((x) => x.length).slice(0, 3)) res = zusammenfuehren(res, await claudeLiest(p));
  const n = await deckblattUebernehmen(db, id, o, res, nr);
  log.push(`🔎 Unterlagen ${o?.nr || id}: ${nr} Datei(en) gelesen, ${n} Felder übernommen`);
  return n;
}
/** Vorhandene Aufträge mit Unterlagen neu auslesen (älteste Auslese zuerst, nur nicht abgerechnete/stornierte) */
async function dokNachlesen(db: any, anzahl: number, ab: string) {
  const { data } = await db.from("docs").select("id,data").eq("col", "auftraege");
  const { data: fo } = await db.from("docs").select("data").eq("col", "fotos").eq("data->>kat", "unterlagen");
  const mitDateien = new Set((fo || []).map((r: any) => r.data?.auftragId));
  const offen = (data || []).filter((r: any) => mitDateien.has(r.id) && !r.data.storniert && !r.data.abgerechnet && !r.data.test && !r.data.dokInfo && (!ab || r.id > ab))
    .sort((a: any, b: any) => a.id.localeCompare(b.id));
  const log: string[] = []; let fertig = 0;
  for (const r of offen.slice(0, anzahl)) {
    try { await deckblattAusGespeicherten(db, r.id, r.data, log); fertig++; } catch (e: any) { log.push(`⚠ ${r.data.nr}: ${e.message || e}`); }
  }
  return { fertig, rest: Math.max(0, offen.length - fertig), log };
}
/** Ergebnisse mehrerer Pakete: erstes nicht leeres Feld gewinnt, Listen werden ergänzt */
function zusammenfuehren(a: any, b: any) {
  if (!a) return b; if (!b) return a;
  const out: any = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (Array.isArray(v)) { const alt = Array.isArray(a[k]) ? a[k] : []; const seen = new Set(alt.map((x: any) => JSON.stringify(x))); out[k] = [...alt, ...v.filter((x: any) => !seen.has(JSON.stringify(x)))]; }
    else if (!String(a[k] ?? "").trim()) out[k] = v;
  }
  out.unsicher = (out.unsicher || []).filter((k: string) => !String(out[k] ?? "").trim());
  return out;
}

/** Nur leere Felder füllen – von Hand Eingetragenes bleibt */
async function deckblattUebernehmen(db: any, id: string, o: any, res: any, dateien = 0) {
  if (!res || !o) return 0;
  const p: any = {};
  // Alles Gelesene für die Monteure aufheben (Kontakte, Anlagen, Hinweise, was in welcher Datei steht)
  const liste = (x: any, n = 40) => (Array.isArray(x) ? x.filter((y) => y && typeof y === "object").slice(0, n) : []);
  const felder: any = {}; for (const [k, v] of Object.entries(res)) if (typeof v === "string" || typeof v === "number") { const t = String(v).trim(); if (t && t !== "-") felder[k] = t; }
  p.dokInfo = { am: Date.now(), dateien: dateien || liste(res.dateien).length, felder, kontakte: liste(res.kontakte, 20), anlagen: liste(res.anlagen), hinweise: liste(res.hinweise), liste: liste(res.dateien, 20),
    achtung: (Array.isArray(res.achtung) ? res.achtung : []).map((x: any) => String(x || "").trim()).filter(Boolean).slice(0, 6) };
  for (const k of DECK_FELDER) { const v = String(res[k] ?? "").trim(); if (v && v !== "-" && !o[k]) p[k] = v; }
  if (!o.bauvorhaben && res.bauvorhabenName) p.bauvorhaben = String(res.bauvorhabenName).trim();
  if (!o.plzOrt && res.adresse) { const m = String(res.adresse).match(/(\d{5}\s+[^,]+)$/); if (m) p.plzOrt = m[1].trim(); }
  if (!o.kw && parseInt(res.kw, 10)) p.kw = parseInt(res.kw, 10);
  // Was Claude nicht sicher lesen konnte (oder was fehlt) – die App zeigt dort „bitte im Dokument nachsehen“
  const unsicher = (Array.isArray(res.unsicher) ? res.unsicher : []).map(String).filter((k: string) => [...DECK_FELDER, "bauvorhabenName"].includes(k));
  for (const k of ["bauleiterTel", "adresse"]) if (!o[k] && !p[k] && !unsicher.includes(k)) unsicher.push(k);
  p.deckUnsicher = unsicher;
  await updDoc(db, "auftraege", id, { ...p, deckblattGelesenAm: Date.now() }); Object.assign(o, p);
  return Object.keys(p).filter((k) => k !== "deckUnsicher" && k !== "dokInfo").length;
}

// ---------- Lexware Office: Rechnung als Entwurf anlegen, sobald der Chef sie freigibt ----------
// Schlüssel: Secret LEXWARE_API_KEY. Zwei Kunden in Lexware: meta Deutschland (de) und meta Luxemburg (lu).
// Luxemburg erkennt die App am Zuschlag „+20%LUX“ in der meta-Abrechnung. Steuer, Zahlungsbedingungen und
// Schlusstext übernimmt sie von der letzten Rechnung an denselben Kunden – so wie ihr es bisher macht.
const LEX_API = "https://api.lexware.io/v1";
const LEX_LINK = "https://app.lexware.de/permalink/invoices/edit/";
// Luxemburg: die meta-Abrechnung ist netto, auf die Rechnung an meta Luxemburg kommen 17 % MwSt (luxemburgischer Satz).
// Beim Abgleich mit Lexware wird deshalb netto + 17 % mit dem Brutto der Lexware-Rechnung verglichen.
const UST_LU = 17;
const rund2 = (x: number) => Math.round(x * 100) / 100;
const erwartetVon = (f: any) => { const netto = rund2(Number(f?.summe) || 0), satz = (f?.kunde || kundeAusAbrechnung(f)) === "lu" ? UST_LU : null;
  return { netto, satz, brutto: satz == null ? null : rund2(netto * (1 + satz / 100)) }; };
const warte = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function lex(pfad: string, init: any = {}) {
  const key = Deno.env.get("LEXWARE_API_KEY");
  if (!key) throw Object.assign(new Error("Der Lexware-Schlüssel ist noch nicht hinterlegt."), { code: "lex_fehlt" });
  for (let i = 0; i < 4; i++) {
    const r = await fetch(LEX_API + pfad, { ...init, headers: { Authorization: "Bearer " + key, Accept: "application/json", "Content-Type": "application/json" } });
    if (r.status === 429) { await warte(900 * (i + 1)); continue; }
    const t = await r.text();
    if (!r.ok) throw Object.assign(new Error(r.status === 401 ? "Lexware lehnt den Schlüssel ab – bitte neu hinterlegen." : `Lexware ${r.status}: ${t.slice(0, 300)}`), { code: r.status === 401 ? "lex_schluessel" : "lex_fehler" });
    await warte(550); // Lexware erlaubt höchstens 2 Anfragen pro Sekunde
    return t ? JSON.parse(t) : {};
  }
  throw new Error("Lexware ist gerade ausgelastet – bitte gleich noch einmal.");
}
const kontaktLand = (c: any) => String(c?.addresses?.billing?.[0]?.countryCode || c?.addresses?.shipping?.[0]?.countryCode || "").toUpperCase();
const kontaktName = (c: any) => c?.company?.name || [c?.person?.firstName, c?.person?.lastName].filter(Boolean).join(" ") || "";
async function lexKunden(db: any) {
  const alle: any[] = [];
  for (let seite = 0; seite < 8; seite++) {
    const r = await lex(`/contacts?customer=true&size=250&page=${seite}`);
    for (const c of r.content || []) if (/\bmeta\b/i.test(kontaktName(c))) alle.push({ id: c.id, name: kontaktName(c), land: kontaktLand(c), nr: c.roles?.customer?.number ?? "" });
    if (r.last !== false) break;
  }
  const fest = (await getDoc(db, "lohn", "lexware")) || {};
  // Nur die beiden bestehenden meta-Kunden (Deutschland und Luxemburg) – nie einen neuen anlegen oder einen später angelegten nehmen:
  // fest zugeordnet, sonst je Land der älteste (kleinste Kundennummer)
  const wahl = (k: string, land: string) => alle.find((c) => c.id === fest[k])
    || alle.filter((c) => c.land === land && /meta\s*trennwand/i.test(c.name)).sort((a, b) => (Number(a.nr) || 1e9) - (Number(b.nr) || 1e9))[0] || null;
  return { de: wahl("de", "DE"), lu: wahl("lu", "LU"), alle };
}
// Dienstleistung „Bauleistung Meta“ aus Lexware (Artikel → Dienstleistungen) – steht auf jeder Rechnung an meta
// Alle Artikel (Dienstleistungen und Produkte); fest gewählter Artikel steht in lohn/lexware.artikel
async function lexArtikelListe() {
  const alle: any[] = [];
  for (let seite = 0; seite < 8; seite++) {
    const r = await lex(`/articles?size=250&page=${seite}`);
    for (const a of r.content || []) if (!a.archived) alle.push({ id: a.id, nr: String(a.articleNumber ?? "").trim(), name: a.title || "", typ: a.type || "", einheit: a.unitName || "", besch: typeof a.description === "string" ? a.description : null });
    if (r.last !== false) break;
  }
  return alle;
}
// Fester Artikel je Kunde (Lexware → Artikel → Service): Nr. 11 = meta Luxemburg, Nr. 12 = meta Deutschland
const ARTIKEL_NR: Record<string, string> = { lu: "11", de: "12" };
const artikelNachNr = (alle: any[], kunde: string) => { const t = (alle || []).filter((a) => a.nr === ARTIKEL_NR[kunde]); return t.find((a) => /service/i.test(a.typ)) || t[0] || null; };
const istBauleistung = (t: string) => /bau\s*-?\s*leistung/i.test(t || "");
async function lexArtikel(db: any) {
  const fest = ((await getDoc(db, "lohn", "lexware")) || {}).artikel;
  const alle = await lexArtikelListe();
  const gef = alle.find((a) => a.id === fest) || alle.find((a) => istBauleistung(a.name) && /meta/i.test(a.name)) || (alle.filter((a) => istBauleistung(a.name)).length === 1 ? alle.find((a) => istBauleistung(a.name)) : null);
  return { artikel: gef || null, artikelAlle: alle.slice(0, 300) };
}
// Notlösung: Position „Bauleistung …“ aus der letzten Rechnung an denselben Kunden übernehmen (mit Artikel-Verknüpfung, falls vorhanden)
const ausVorlage = (v: any) => { const x = (v?.lineItems || []).find((l: any) => istBauleistung(l.name)); return x ? { id: x.id || null, name: x.name, einheit: x.unitName || "" } : null; };
async function lexStatus(db: any) {
  try { const k = await lexKunden(db); let a: any = { artikel: null, artikelAlle: [] }, artikelFehler = "";
    try { a = await lexArtikel(db); } catch (e: any) { artikelFehler = e.message || String(e); }
    if (!a.artikel) { for (const c of [k.de, k.lu]) { if (!c || a.artikel) continue; try { const v = ausVorlage(await lexVorlage(c.id)); if (v) a.artikel = { ...v, ausRechnung: true }; } catch (_) { /* weiter */ } } }
    const artikelKunde = { lu: artikelNachNr(a.artikelAlle, "lu"), de: artikelNachNr(a.artikelAlle, "de") };
    let layouts: any = null; try { layouts = { de: (await lexLayout("de"))?.name || null, lu: (await lexLayout("lu"))?.name || null }; } catch (_) { /* ohne */ }
    return { ok: true, ...k, ...a, artikelKunde, artikelFehler, layouts }; }
  catch (e: any) { return { ok: false, code: e.code || "", fehler: e.message || String(e) }; }
}
async function lexVorlage(kontaktId: string) {
  const l = await lex(`/voucherlist?voucherType=invoice&voucherStatus=open,paid,paidoff&contactId=${kontaktId}&sort=voucherDate,DESC&size=5`);
  for (const v of l.content || []) { try { return await lex(`/invoices/${v.id}`); } catch (_) { /* nächste */ } }
  return null;
}
/** Drucklayout in Lexware: Rechnungen an meta Luxemburg mit Layout „Luxemburg“, alle anderen mit „Standard“ */
async function lexLayout(kunde: string) {
  const l = await lex("/print-layouts");
  const alle = (Array.isArray(l) ? l : l?.content || []) as any[];
  const name = (x: any) => String(x?.name || "").trim();
  // „Luxemburg“ – in Lexware auch als „LUXENBURG“ geschrieben
  if (kunde === "lu") return alle.find((x) => /lu[xs]+[ce]?[mn]b/i.test(name(x))) || alle.find((x) => /^lux/i.test(name(x))) || null;
  return alle.find((x) => /^standard$/i.test(name(x))) || alle.find((x) => x.default) || null;
}
async function lexDoppelt(kontaktId: string, f: any) {
  const netto = rund2(Number(f.summe) || 0); if (!netto) return null;
  const betraege = [netto, rund2(netto * 1.17), rund2(netto * 1.19)];
  const nrs = [f.nr, ...(f.fuer || [])].filter(Boolean).map((n: string) => String(n).trim());
  const l = await lex(`/voucherlist?voucherType=invoice&voucherStatus=draft,open,paid,paidoff&contactId=${kontaktId}&sort=voucherDate,DESC&size=100`);
  for (const v of l.content || []) {
    if (!betraege.some((x) => Math.abs((Number(v.totalAmount) || 0) - x) < 0.02)) continue;
    try { const d = await lex(`/invoices/${v.id}`);
      // Text ohne Leerzeichen um „/“ und „-“, dann Nummer als ganzes Wort suchen (17023 ≠ 170231, 17463/3 ≠ 17463/31)
      const t = " " + [d.title, d.introduction, d.remark, ...(d.lineItems || []).flatMap((x: any) => [x.name, x.description])].filter(Boolean).join(" ").replace(/\s*([/-])\s*/g, "$1").toUpperCase() + " ";
      const enthaelt = (n: string) => { const k = n.replace(/\s*([/-])\s*/g, "$1").toUpperCase(); let i = t.indexOf(k);
        while (i >= 0) { const vor = t[i - 1], nach = t[i + k.length]; if (!/[0-9]/.test(vor) && !/[0-9/]/.test(nach)) return true; i = t.indexOf(k, i + 1); } return false; };
      if (nrs.some(enthaelt))
        return { id: v.id, nr: v.voucherNumber || "", datum: String(v.voucherDate || "").slice(0, 10).split("-").reverse().join("."), betrag: v.totalAmount, status: v.voucherStatus };
    } catch (_) { /* nächste */ }
  }
  return null;
}
/** Mail an meta mit der Rechnung: Empfänger, Betreff und Text (für das Senden und die Vorschau gleich) */
async function rechnungMail(db: any, f: any, fid: string, nr: string, datum: string) {
  const o = (await getDoc(db, "auftraege", f.auftragId || fid)) || {};
  const s = (await getDoc(db, "einstellungen", "allgemein")) || {};
  const test = !!o.test || /^TEST/i.test(String(o.nr || f.nr || ""));
  const an = test ? String(s.testEmail || "jd.brueder.meta@gmail.com") : String(s.rechnungEmail || "rechnung-buha@meta.de");
  const body = `Sehr geehrte Damen und Herren,\n\nim Anhang finden Sie Ihre Rechnung ${nr} vom ${datum}.\n\nBei Fragen stehen wir Ihnen gerne zur Verfügung.\n\nMit freundlichen Grüßen\n\nJonathan & David Apelt`;
  return { an, test, betreff: `Rechnung ${nr} von JD Brüder GbR`, body };
}
const datumDE = (t: any) => new Date(t || Date.now()).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric" });
const anschriftZeilen = (name: string, a: any) => [name, a?.supplement, a?.street, [a?.zip, a?.city].filter(Boolean).join(" "), a?.countryCode && a.countryCode !== "DE" ? a.countryCode : ""].filter((x) => x && String(x).trim());
/** Vorschau einer fertigen bzw. schon angelegten Rechnung aus Lexware */
async function vorschauAusLex(db: any, f: any, fid: string) {
  const r = await lex(`/invoices/${f.lexId}`);
  const nr = r.voucherNumber || "RE…", datum = datumDE(r.voucherDate);
  const tp = r.totalPrice || {};
  return { ok: true, vorschau: { schon: true, entwurf: r.voucherStatus === "draft", nr, datum, layout: f.lexLayout || "", titel: r.title || "Rechnung",
    anschrift: anschriftZeilen(r.address?.name || f.lexKunde || "", r.address), einleitung: r.introduction || "", bemerkung: r.remark || "",
    zahlung: r.paymentConditions?.paymentTermLabel || "", leistungsdatum: r.shippingConditions?.shippingDate ? datumDE(r.shippingConditions.shippingDate) : "",
    positionen: (r.lineItems || []).filter((x: any) => x.type !== "text").map((x: any) => ({ name: x.name, beschreibung: x.description || "", menge: x.quantity, einheit: x.unitName || "", netto: x.unitPrice?.netAmount, satz: x.unitPrice?.taxRatePercentage })),
    netto: tp.totalNetAmount, steuer: tp.totalTaxAmount, brutto: tp.totalGrossAmount, steuerHinweis: r.taxConditions?.taxTypeNote || "",
    mail: await rechnungMail(db, f, fid, nr, datum) } };
}
async function lexRechnung(db: any, fid: string, fertig = false, vorschau = false) {
  try {
    const f = await getDoc(db, "finanzen", fid);
    if (!f) return { fehler: "Abrechnung nicht gefunden." };
    if (vorschau && f.lexId) return await vorschauAusLex(db, f, fid);
    if (f.lexId) return { ok: true, id: f.lexId, link: LEX_LINK + f.lexId, schon: true, kunde: f.lexKunde || "" };
    const kunde = f.kunde || kundeAusAbrechnung(f);
    const k = await lexKunden(db), kontakt = (k as any)[kunde];
    const kName = kunde === "lu" ? "meta Luxemburg" : "meta Deutschland";
    if (!kontakt) return { fehler: `In Lexware gibt es keinen eindeutigen Kunden „${kName}“ – bitte unter Setup → Lexware zuordnen.`, alle: k.alle };
    const vorlage = await lexVorlage(kontakt.id);
    if (!vorlage) return { fehler: `Für ${kontakt.name} gibt es in Lexware noch keine Rechnung, von der die App Steuer und Zahlungsbedingungen übernehmen kann. Bitte die erste Rechnung von Hand schreiben.` };
    // Schutz gegen doppelte Rechnungen: gibt es an diesen Kunden schon eine nicht stornierte Rechnung mit diesem Betrag und dieser Auftragsnummer?
    const doppelt = await lexDoppelt(kontakt.id, f);
    // Layout: Luxemburg muss gefunden werden, sonst keine Rechnung (falsches Layout wäre bei meta Luxemburg nicht richtig)
    let layout: any = null, layoutFehler = ""; try { layout = await lexLayout(kunde); } catch (e: any) { layoutFehler = e.message || String(e); }
    if (kunde === "lu" && !layout) {
      let namen = ""; try { const l = await lex("/print-layouts"); namen = ((Array.isArray(l) ? l : l?.content || []) as any[]).map((x) => `„${x.name}“`).join(", "); } catch (_) { /* ohne */ }
      return { fehler: `Das Drucklayout „Luxemburg“ wurde in Lexware nicht gefunden – die Rechnung an meta Luxemburg wurde nicht angelegt.${namen ? ` Lexware meldet diese Layouts: ${namen}.` : ""}${layoutFehler ? ` (Lexware: ${layoutFehler})` : ""}`, code: "layout" };
    }
    if (doppelt) return { fehler: `Für ${f.nr} gibt es in Lexware schon die Rechnung ${doppelt.nr || "(Entwurf)"} vom ${doppelt.datum} über ${Number(doppelt.betrag).toLocaleString("de-DE", { style: "currency", currency: "EUR" })} – es wurde keine zweite angelegt.`, doppelt, code: "doppelt" };
    const tc = vorlage.taxConditions || {};
    const steuer = tc.taxType && tc.taxType !== "gross" ? { taxType: tc.taxType, ...(tc.taxSubType ? { taxSubType: tc.taxSubType } : {}), ...(tc.taxTypeNote ? { taxTypeNote: tc.taxTypeNote } : {}) } : { taxType: "net" };
    // Luxemburg immer 17 % auf die Netto-Summe von meta, sonst der Satz der letzten Rechnung an denselben Kunden
    const satz = kunde === "lu" ? UST_LU : vorlage.lineItems?.find((x: any) => x.unitPrice)?.unitPrice?.taxRatePercentage ?? 19;
    const o = (await getDoc(db, "auftraege", f.auftragId || fid)) || {};
    // Eine Position „Bauleistung Meta“ (Dienstleistung aus Lexware) über die ganze Summe, darunter Auftrag bzw. Reklamation und Ort
    // Artikel 11 (Luxemburg) bzw. 12 (Deutschland); fehlt er, wie bisher „Bauleistung Meta“
    const art: any = artikelNachNr(await lexArtikelListe().catch(() => []), kunde) || (await lexArtikel(db).then((x) => x.artikel).catch(() => null)) || ausVorlage(vorlage);
    const artTyp = /product/i.test(art?.typ || "") ? "material" : "service";
    const text = rechnungsZeile(f, o);
    // Die Beschreibung des Artikels (Nr. 11 / 12) muss immer auf der Rechnung stehen – Auftrag und Ort kommen darunter
    let artBesch = "";
    if (art?.id && !art.ausRechnung) { artBesch = String(art.besch ?? "").trim(); if (!art.besch) { try { artBesch = String((await lex(`/articles/${art.id}`)).description || "").trim(); } catch (_) { /* ohne */ } } }
    const beschreibung = (artBesch && !artBesch.includes(text) ? `${artBesch}\n\n${text}` : artBesch || text).slice(0, 2000);
    const zeile = (mitArtikel: boolean) => [{ type: mitArtikel ? artTyp : "custom", ...(mitArtikel ? { id: art!.id } : {}), name: art?.name || "Bauleistung Meta", description: beschreibung,
      quantity: 1, unitName: art?.einheit || "pauschal", unitPrice: { currency: "EUR", netAmount: Math.round(Number(f.summe) * 100) / 100, taxRatePercentage: satz } }];
    let zeilen = zeile(!!art?.id);
    const tag = (t: number) => new Date(t).toISOString().replace("Z", "+00:00");
    const body: any = {
      voucherDate: tag(Date.now()),
      address: { contactId: kontakt.id },
      lineItems: zeilen,
      totalPrice: { currency: "EUR" },
      taxConditions: steuer,
      shippingConditions: { shippingType: "service", shippingDate: tag(o.abschluss?.am || f.datum || Date.now()) },
      title: "Rechnung",
      ...(layout?.id ? { printLayoutId: layout.id } : {}),
    };
    if (vorlage.introduction) body.introduction = vorlage.introduction;
    if (vorlage.paymentConditions) body.paymentConditions = vorlage.paymentConditions;
    if (vorlage.remark) body.remark = vorlage.remark;
    // Nur ansehen: so, wie die Rechnung angelegt und verschickt würde – in Lexware wird nichts angelegt
    if (vorschau) {
      let ks: any = {}; try { ks = await lex(`/contacts/${kontakt.id}`); } catch (_) { /* nur Name */ }
      const netto = Math.round(Number(f.summe) * 100) / 100, steuerfrei = !["net", "gross"].includes(steuer.taxType);
      const st = steuerfrei ? 0 : Math.round(netto * satz) / 100;
      return { ok: true, vorschau: { schon: false, nr: "RE… (vergibt Lexware)", datum: datumDE(Date.now()), layout: layout?.name || "Standard", titel: "Rechnung",
        anschrift: anschriftZeilen(kontakt.name, ks?.addresses?.billing?.[0]), kundenNr: kontakt.nr, einleitung: body.introduction || "", bemerkung: body.remark || "",
        zahlung: body.paymentConditions?.paymentTermLabel || "", leistungsdatum: datumDE(o.abschluss?.am || f.datum || Date.now()),
        positionen: zeilen.map((x: any) => ({ name: x.name, beschreibung: x.description, menge: x.quantity, einheit: x.unitName, netto: x.unitPrice.netAmount, satz: steuerfrei ? 0 : satz })),
        netto, steuer: st, brutto: Math.round((netto + st) * 100) / 100, steuerHinweis: steuer.taxTypeNote || (steuerfrei ? "Steuerschuldnerschaft des Leistungsempfängers" : ""),
        mail: await rechnungMail(db, f, fid, "RE…", datumDE(Date.now())) } };
    }
    let r: any;
    const ziel = "/invoices" + (fertig ? "?finalize=true" : "");
    try { r = await lex(ziel, { method: "POST", body: JSON.stringify(body) }); }
    catch (e: any) { if (!art?.id || e.code !== "lex_fehler") throw e; body.lineItems = zeilen = zeile(false); r = await lex(ziel, { method: "POST", body: JSON.stringify(body) }); } // Verknüpfung mit dem Artikel abgelehnt → gleiche Position ohne Verknüpfung
    await updDoc(db, "finanzen", fid, { lexId: r.id, lexAm: Date.now(), lexKunde: kontakt.name, lexLayout: layout?.name || "", kunde, rechnungStatus: f.rechnungStatus === "offen" ? "freigegeben" : f.rechnungStatus });
    // gleich danach Beträge prüfen (Netto, bei Luxemburg Brutto mit 17 %)
    const abgl: any = await lexAbgleich(db, fid).catch(() => null);
    return { ok: true, id: r.id, link: LEX_LINK + r.id, kunde: kontakt.name, positionen: zeilen.length, text: beschreibung, artikelBeschreibung: !!artBesch, lexBetrag: abgl?.lexBetrag || null };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
/** Aufträge unter „Fertig“ (Bericht da, keine Abrechnung): gibt es in Lexware schon eine Rechnung an meta mit der Auftragsnummer?
 *  anwenden=false: nur auflisten. anwenden=true: Aufträge mit eindeutiger, geschriebener Rechnung → erledigt. */
async function lexFertig(db: any, anwenden: boolean) {
  const orders = await getCol(db, "auftraege"), fin = await getCol(db, "finanzen");
  const fertig = Object.entries(orders).filter(([id, o]: any) => o.abschluss && o.abgerechnet !== true && !o.storniert && !fin[id] && !/^TEST/i.test(o.nr || ""));
  if (!fertig.length) return { ok: true, auftraege: 0, ergebnis: [] };
  const ab = new Date(Math.min(...fertig.map(([, o]: any) => o.abschluss.am || Date.now())) - 45 * 864e5).toISOString().slice(0, 10);
  const k = await lexKunden(db);
  const rechnungen: any[] = [];
  for (const c of k.alle) {
    for (let seite = 0; seite < 6; seite++) {
      const l = await lex(`/voucherlist?voucherType=invoice&voucherStatus=draft,open,paid,paidoff&contactId=${c.id}&voucherDateFrom=${ab}&size=100&page=${seite}`);
      for (const v of l.content || []) rechnungen.push({ id: v.id, nr: v.voucherNumber || "", status: v.voucherStatus, datum: v.voucherDate, betrag: v.totalAmount, kunde: c.name });
      if (l.last !== false) break;
    }
  }
  if (rechnungen.length > 150) return { fehler: `${rechnungen.length} Rechnungen seit ${ab} – zu viele für einen Lauf.` };
  for (const r of rechnungen) { const d = await lex(`/invoices/${r.id}`);
    r.text = [d.title, d.introduction, d.remark, ...(d.lineItems || []).flatMap((x: any) => [x.name, x.description])].filter(Boolean).join(" \n ").replace(/\s+/g, " "); }
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ergebnis: any[] = [];
  for (const [id, o] of fertig as any) {
    const nr = String(o.nr || "").trim(), rk = nr.match(/^R[\s-]?(\d+)/i), [grund, teil] = nr.split("/");
    const genau = rk ? new RegExp(`\\bR\\s*-?\\s*${rk[1]}\\b`, "i") : teil ? new RegExp(`\\b${esc(grund)}\\s*/\\s*${esc(teil)}\\b`) : new RegExp(`\\b${esc(grund)}\\b(?!\\s*/\\s*\\d)`);
    const aehnlich = rk ? new RegExp(`\\b${rk[1]}\\b`) : new RegExp(`\\b${esc(grund)}\\b`);
    const g = rechnungen.filter((r) => genau.test(r.text)), a = g.length ? [] : rechnungen.filter((r) => aehnlich.test(r.text));
    const stelle = (r: any, rx: RegExp) => { const m = r.text.match(rx); return m ? r.text.slice(Math.max(0, (m.index || 0) - 60), (m.index || 0) + 80) : ""; };
    const zeig = (r: any) => ({ rechnung: r.nr || "(Entwurf)", status: r.status, datum: String(r.datum || "").slice(0, 10), betrag: r.betrag, kunde: r.kunde, stelle: stelle(r, genau.test(r.text) ? genau : aehnlich) });
    const geschrieben = g.filter((r) => r.status !== "draft");
    const e: any = { id, nr, ort: o.plzOrt || "", genau: g.map(zeig), aehnlich: a.map(zeig), erledigt: false };
    if (anwenden && geschrieben.length) {
      const r = [...geschrieben].sort((x, y) => String(x.datum).localeCompare(String(y.datum)))[0];
      await updDoc(db, "auftraege", id, { abgerechnet: true, abgerechnetMit: `Lexware-Rechnung ${geschrieben.map((x) => x.nr).join(", ")}`, abgerechnetAm: Date.parse(r.datum) || Date.now(), lexRechnung: { id: r.id, nr: r.nr, status: r.status } });
      e.erledigt = true;
    }
    ergebnis.push(e);
  }
  return { ok: true, ab, rechnungen: rechnungen.length, auftraege: fertig.length, ergebnis };
}
// ---------- Mailverkehr je Auftrag ----------
// Alle Mails mit meta und den Bauleitern (90 Tage) werden in „mails“ abgelegt (nur Inhaber lesen „mails“) und einem Auftrag
// zugeordnet: Gesprächsverlauf → Auftragsnummer → Bauleiter-Adresse. Was nicht passt, landet unter „nicht zugeordnet“.
// Darf die App in Gmail Labels setzen (gmail.modify), bekommt jede Mail zusätzlich den Ordner „JD Aufträge/<Nr> <Bauvorhaben>“.
const ARCHIV_TAGE = 90;
const LABEL_WURZEL = "JD Aufträge";
const textAusHtml = (h: string) => String(h || "").replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, "\n")
  .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
const adresse = (s: string) => (String(s || "").match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) || []).map((x) => x.toLowerCase());
const mailDocId = (msgId: string) => "m_" + msgId;
// gehört zu keinem Auftrag: Mails der App selbst, Google-Hinweise, meta-Übersichten über alle Aufträge
const mailIstSystem = (m: any) => /Anmeldecode|^\s*(AW:|WG:|Re:|Fwd?:)?\s*TEST[-\s]|Testauftrag|Sicherheitswarnung|Google-Konto|Gemini|aktuellen meta-Montageauftr/i.test(m.subject || "")
  || /@(accounts\.)?google\.com|no-?reply@google/i.test(m.sender || "");
async function mailGmailDarfLabels() {
  try { const t = await (await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(await accessToken()))).json(); return /gmail\.modify|mail\.google\.com\//.test(t.scope || ""); }
  catch (_) { return false; }
}
function auftragZuMail(m: any, orders: Record<string, any>, bauleiter: Record<string, string[]>) {
  const nr = nrAusMail(m);
  let id = nr ? findeAuftrag(orders, nr) : "";
  if (id) return { id, grund: "Nummer " + nr };
  // jede 4–6-stellige Nummer im Betreff, die es als Auftrag gibt (z. B. „AW: 17714/1 Termin“)
  for (const k of String(m.subject || "").match(/(?:R\s?-?\s?)?\d{4,6}(?:\/\d{1,2})?/g) || []) {
    const t = findeAuftrag(orders, k.replace(/^R\s*-?\s*/i, "R-")); if (t) return { id: t, grund: "Betreff " + k };
  }
  // Vorgangsnummer von meta (z. B. „Montage in Saarbrücken_123538“, „Aufmaß zu 114039“)
  for (const k of String(m.subject || "").match(/\d{5,7}/g) || []) {
    const l = Object.entries(orders).filter(([, o]: any) => String(o.vorgang || "").trim() === k && !o.storniert);
    const f = l.length > 1 ? l.filter(([, o]: any) => !o.abgerechnet && !o.abschluss) : l;
    if (f.length === 1) return { id: f[0][0], grund: "Vorgang " + k };
  }
  for (const a of [...adresse(m.sender), ...adresse(m.to)]) { const l = bauleiter[a] || []; if (l.length === 1) return { id: l[0], grund: "Bauleiter " + a }; }
  // Name des Bauvorhabens im Betreff (eindeutig unter den offenen Aufträgen)
  const betr = String(m.subject || "").toLowerCase();
  const treffer = Object.entries(orders).filter(([, o]: any) => !o.storniert && !o.abgerechnet && String(o.bauvorhaben || "").length >= 8 && betr.includes(String(o.bauvorhaben).toLowerCase().split(",")[0].trim()));
  if (treffer.length === 1) return { id: treffer[0][0], grund: "Bauvorhaben" };
  // Ort im Betreff, wenn es dort genau einen offenen Auftrag gibt (z. B. „Mönchengladbach“)
  const ort = (o: any) => String(o.plzOrt || "").replace(/^\s*(?:[A-Z]{1,2}-)?\d{4,5}\s+/, "").split(/[,(]/)[0].trim().toLowerCase();
  const wort = (t: string) => new RegExp(`(^|[^a-zäöüß])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-zäöüß]|$)`).test(betr);
  const orte = Object.entries(orders).filter(([, o]: any) => !o.storniert && !o.abgerechnet && !o.abschluss && ort(o).length >= 5 && wort(ort(o)));
  if (orte.length === 1) return { id: orte[0][0], grund: "Ort" };
  return { id: "", grund: "" };
}
async function mailAnzahlSetzen(db: any, ids: Set<string>, altBis = 0) {
  for (const id of ids) {
    if (!id) continue;
    const { data, error } = await db.from("docs").select("id,datum:data->datum,aus:data->aus,von:data->>von,betreff:data->>betreff").eq("col", "mails").eq("data->>auftragId", id);
    if (error) throw error;
    const letzte = Math.max(0, ...(data || []).map((r: any) => Number(r.datum) || 0));
    // neueste eingegangene Mail: daraus macht die App „Neue Nachricht zu Auftrag …“ (alt = war schon vor der Umstellung da)
    const ein = (data || []).filter((r: any) => !r.aus && !/jd\.brueder\.meta@/i.test(r.von || "")).sort((a: any, b: any) => b.datum - a.datum)[0];
    const mailEin = ein ? { id: ein.id, am: ein.datum, von: ein.von, betreff: ein.betreff, alt: ein.datum < altBis } : null;
    await updDoc(db, "auftraege", id, { mailAnzahl: (data || []).length, mailLetzte: letzte || null, mailEin });
  }
}
async function mailOffenZaehlen(db: any) {
  const { count } = await db.from("docs").select("id", { count: "exact", head: true }).eq("col", "mails").like("id", "m_%").eq("data->>auftragId", "").neq("data->>zuordnung", "ignoriert");
  const offen = count || 0;
  await setDoc(db, "lohn", "mailinfo", { offen, am: Date.now() });
  return offen;
}
// Gmail-Ordner: je Auftrag ein Label unter „JD Aufträge“, alte (abgerechnet > 30 Tage) werden wieder entfernt
async function mailLabels(db: any, st: any, orders: Record<string, any>, ende: number) {
  st.labels = st.labels || {};
  const alle = (await gmail("labels")).labels || [];
  const finde = (n: string) => alle.find((l: any) => l.name === n);
  const neu = async (name: string) => { const ex = finde(name); if (ex) return ex.id;
    const l = await gmail("labels", { method: "POST", body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }) }); alle.push(l); return l.id; };
  await neu(LABEL_WURZEL);
  const { data } = await db.from("docs").select("id,data").eq("col", "mails").like("id", "m_%").neq("data->>auftragId", "").is("data->>label", null).limit(300);
  const jeAuftrag: Record<string, string[]> = {};
  for (const r of data || []) { const a = r.data?.auftragId; if (a && orders[a]) (jeAuftrag[a] = jeAuftrag[a] || []).push(r.id); }
  let n = 0;
  for (const [aid, docIds] of Object.entries(jeAuftrag)) {
    if (Date.now() > ende) break;
    const o = orders[aid]; const name = `${LABEL_WURZEL}/${String(o.nr || aid).replace(/\//g, "-")}${o.bauvorhaben ? " " + String(o.bauvorhaben).replace(/\//g, "-").slice(0, 40) : ""}`;
    const lid = st.labels[aid] || await neu(name); st.labels[aid] = lid;
    await gmail("messages/batchModify", { method: "POST", body: JSON.stringify({ ids: docIds.map((d) => d.slice(2)), addLabelIds: [lid] }) });
    for (const d of docIds) await updDoc(db, "mails", d, { label: lid });
    n += docIds.length;
  }
  // aufräumen: Aufträge, die seit über 30 Tagen abgerechnet sind
  for (const [aid, lid] of Object.entries(st.labels)) {
    const o = orders[aid]; const alt = !o || (o.abgerechnet && (o.abgerechnetAm || 0) < Date.now() - 30 * 864e5) || o.storniert;
    if (!alt) continue;
    try { await gmail("labels/" + lid, { method: "DELETE" }); } catch (_) { /* schon weg */ }
    delete st.labels[aid];
  }
  return n;
}
/** Korrektur von meta → Chefs: antippen und annehmen */
async function pushKorrektur(db: any, fid: string, f: any) {
  const eur = (x: any) => Number(x || 0).toLocaleString("de-DE", { style: "currency", currency: "EUR" }), k = f.korrektur;
  await pushSenden(db, await chefIds(db), { titel: `Korrektur von meta: ${f.nr}`, text: `${k.summe != null ? `Neu ${eur(k.summe)} statt ${eur(k.alt)}` : `meta hat die Abrechnung geändert`} – in der neuen Ansicht annehmen`, url: APP_URL + "vorschau/#a-" + encodeURIComponent(f.auftragId || fid) }).catch((e) => console.error(e));
}
const KORREKTUR_PROMPT = `Das Bild zeigt Positionen einer Montageabrechnung von meta Trennwandanlagen (Spalten meist: Artikel, Menge, EP, GP). Lies jede Zeile ab.
Antworte NUR mit einem JSON-Objekt: {"positionen":[{"artikel":"","menge":0,"ep":0,"gp":0}],"summe":0}. Zahlen mit Punkt. Summenzeilen gehören nicht in "positionen". "summe" nur, wenn sie im Bild steht, sonst 0. Ist es kein Bild einer Abrechnung, "positionen":[].`;
/** Antwort von meta auf eine Abrechnung („= 2868.20“ mit Bild) als Korrektur an der Abrechnung vormerken */
async function korrekturVormerken(db: any, auftragId: string, m: any, melden: boolean) {
  const k = korrekturLesen(m); if (!k) return false;
  const am = Date.parse(m.date) || Date.now();
  const kand: [string, any][] = [];
  for (const fid of [auftragId, auftragId + "~fuer"]) { const f = await getDoc(db, "finanzen", fid); if (f && (f.datum || 0) <= am) kand.push([fid, f]); }
  if (!kand.length) return false;
  // dieselbe Abrechnung wie im Verlauf, sonst die jüngste davor
  const ver = [] as any[]; for (const x of kand) { const d = await getDoc(db, "mails", mailDocId(x[1].mailId || "")); if (d?.threadId === m.threadId) ver.push(x); }
  const [fid, f] = (ver.length ? ver : kand).sort((a: any, b: any) => (b[1].datum || 0) - (a[1].datum || 0))[0];
  if ((f.korrektur?.am || 0) >= am) return false;
  // Positionen aus dem Bild lesen
  let bild: any[] = [], bildSumme = 0;
  const bilder = (m.attachments || []).filter((a: any) => /^image\/(png|jpe?g|webp|gif)$/i.test(a.mimeType || "") && !/^image0\d\d/i.test(a.filename || "")).slice(0, 4);
  if (bilder.length) {
    try {
      const bl: any[] = []; for (const a of bilder) bl.push(block(a.mimeType.toLowerCase().replace("jpg", "jpeg"), (await laden(m, a)).b64));
      const r = await claudeLiest(bl, KORREKTUR_PROMPT);
      bild = (r?.positionen || []).filter((p: any) => p?.artikel && isFinite(+p.gp)).map((p: any) => ({ artikel: String(p.artikel), menge: +p.menge || 0, ep: +p.ep || 0, gp: +p.gp || 0 })); bildSumme = +r?.summe || 0;
    } catch (e) { console.error("Korrektur-Bild", e); }
  }
  const summe = k.summe ?? (k.plus != null ? rund((f.summe || 0) + k.plus) : bildSumme || null);
  const p = korrekturPositionen(f.positionen || [], f.summe || 0, bild, summe);
  const kor = { mailId: m.id, threadId: m.threadId, am, von: m.sender, betreff: m.subject || "", text: k.text, art: p.art || "mail", alt: f.summe ?? null, summe, positionen: p.positionen, zusatz: bild, status: "neu" };
  await updDoc(db, "finanzen", fid, { korrektur: kor });
  if (melden) await pushKorrektur(db, fid, { ...f, korrektur: kor });
  return true;
}
/** Läuft jede Minute: nur wenn sich das Postfach seit dem letzten Mal verändert hat, Mails abholen und zuordnen */
// Mails, die ein Inhaber als lohn/mailausgang-… angelegt hat, gehen aus dem meta-Postfach raus.
// Bewusst in "lohn": dort dürfen laut Datenbank-Regel nur Inhaber schreiben (nicht Subs, Mitarbeiter oder meta).
async function mailAusgang(db: any) {
  const { data } = await db.from("docs").select("id,data").eq("col", "lohn").like("id", "mailausgang-%").eq("data->>status", "offen").limit(5);
  for (const r of data || []) {
    const d = r.data || {}, an = (Array.isArray(d.an) ? d.an : [d.an]).map((x: any) => String(x || "").trim()).filter((x: string) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(x));
    if (!an.length || !d.betreff || !d.text) { await updDoc(db, "lohn", r.id, { status: "fehler", fehler: "Empfänger, Betreff oder Text fehlt" }); continue; }
    await updDoc(db, "lohn", r.id, { status: "sendet" });
    try {
      const m = await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: an, subject: String(d.betreff), body: String(d.text) }) }) });
      await updDoc(db, "lohn", r.id, { status: "gesendet", gesendetAm: Date.now(), msgId: m?.id || "", threadId: m?.threadId || "" });
      // gehört die Mail zu einem Auftrag, steht sie sofort in seinen Mails (Antworten von meta im selben Verlauf kommen dazu)
      if (d.auftragId && m?.id) await setDoc(db, "mails", mailDocId(m.id), { auftragId: d.auftragId, zuordnung: "auto", grund: "Aus der App gesendet", threadId: m.threadId || "", msgId: m.id, von: "App", an: an.join(", "), betreff: String(d.betreff), datum: Date.now(), snippet: String(d.text).slice(0, 300), text: String(d.text).slice(0, 12000), aus: true, anh: [], link: "" });
      if (d.auftragId && d.kwEintrag) { const o = await getDoc(db, "auftraege", d.auftragId); const l = (o?.kwVerschoben || []).map((v: any) => v.am === d.kwEintrag ? { ...v, mailAm: Date.now(), threadId: m?.threadId || "" } : v); if (o) await updDoc(db, "auftraege", d.auftragId, { kwVerschoben: l }); }
    } catch (e: any) { await updDoc(db, "lohn", r.id, { status: "fehler", fehler: e.message || String(e) }); }
  }
}
async function schnell(db: any) {
  const hid = String((await gmail("profile")).historyId || ""), alt = (await getDoc(db, "mails", "schnell")) || {};
  if (hid && alt.historyId === hid) return { neu: false };
  if (alt.lauf && Date.now() - alt.lauf < 4 * 60_000) return { laeuft: true };
  await setDoc(db, "mails", "schnell", { ...alt, lauf: Date.now() });
  const r: any = { neu: true };
  try {
    const a: any = await abruf(db, "zeitplan"); r.abruf = { neu: a.neu, weitere: a.weitere, uebersprungen: a.uebersprungen };
    const ar: any = await mailArchiv(db, 40_000); r.archiv = { neu: ar.neu, rest: ar.rest };
    const fertig = !a.uebersprungen && !a.weitere && !ar.rest;
    await setDoc(db, "mails", "schnell", { historyId: fertig ? hid : alt.historyId || "", lauf: null, am: Date.now() });
  } catch (e: any) { await setDoc(db, "mails", "schnell", { historyId: hid, lauf: null, am: Date.now(), fehler: e.message || String(e) }); throw e; } // der 15-Minuten-Lauf holt es nach
  return r;
}
async function mailArchiv(db: any, budget = 45_000, probe = false) {
  const ende = Date.now() + budget;
  const st = (await getDoc(db, "mails", "archiv")) || { threads: {} };
  st.threads = st.threads || {};
  const orders = await getCol(db, "auftraege");
  const bauleiter: Record<string, string[]> = {};
  for (const [id, o] of Object.entries(orders) as any) {
    if (o.storniert || (o.abgerechnet && (o.abgerechnetAm || 0) < Date.now() - 60 * 864e5)) continue;
    for (const a of adresse(o.bauleiterMail)) (bauleiter[a] = bauleiter[a] || []).push(id);
  }
  // Das Postfach (jd.brueder.meta@gmail.com) ist nur für die meta-Arbeit da: alles außer Werbung/Spam ablegen.
  // Eine einfache Suche – lange Adresslisten zählen bei Google als teure Abfrage und werden gebremst.
  const q = `newer_than:${ARCHIV_TAGE}d -category:promotions -category:social -in:chats`;
  const zu: any[] = []; let pageToken = "";
  for (let s = 0; s < 6; s++) {
    const l = await gmail(`threads?q=${encodeURIComponent(q)}&maxResults=100${pageToken ? "&pageToken=" + pageToken : ""}`);
    for (const t of l.threads || []) if (st.threads[t.id] !== t.historyId) zu.push(t);
    if (!l.nextPageToken) break; pageToken = l.nextPageToken;
  }
  const erg: any = { threads: zu.length, neu: 0, zugeordnet: 0, offen: 0, beispiele: [] as any[] };
  const geaendert = new Set<string>(), neueMails: any[] = [];
  let gelesen = 0;
  for (const t of zu) {
    if (Date.now() > ende || gelesen >= 60) { erg.rest = true; break; } // Gmail-Kontingent schonen: Rest beim nächsten Lauf
    let th: any;
    try { th = await gmail(`threads/${t.id}?format=full`); gelesen++; await new Promise((r) => setTimeout(r, 250)); }
    catch (e: any) { if (/quota|rate/i.test(e.message || "")) { erg.rest = true; erg.gebremst = true; break; } throw e; }
    const ids = (th.messages || []).map((m: any) => mailDocId(m.id));
    const { data: da } = await db.from("docs").select("id,data").eq("col", "mails").in("id", ids);
    const vorhanden = new Map((da || []).map((r: any) => [r.id, r.data]));
    // Gesprächsverlauf: hängt schon eine Mail dieses Verlaufs an einem Auftrag, gehören die neuen auch dazu
    let verlauf = [...vorhanden.values()].map((d: any) => d?.auftragId).find(Boolean) || "";
    for (const raw of th.messages || []) {
      const did = mailDocId(raw.id); if (vorhanden.has(did)) continue;
      const m = message(raw);
      let z = verlauf ? { id: verlauf, grund: "Verlauf" } : auftragZuMail(m, orders, bauleiter);
      // Mails der App selbst (Anmeldecodes, Testaufträge) gehören zu keinem Auftrag
      const system = !z.id && mailIstSystem(m);
      if (z.id && !verlauf) verlauf = z.id;
      const text = (m.plaintextBody || textAusHtml(m.htmlBody)).slice(0, 12000);
      const doc = {
        auftragId: z.id || "", zuordnung: z.id ? "auto" : system ? "ignoriert" : "", grund: z.id ? z.grund : system ? "App-Mail" : "", threadId: m.threadId, msgId: m.id,
        von: m.sender, an: m.to, betreff: m.subject || "(ohne Betreff)", datum: Date.parse(m.date) || Date.now(),
        snippet: String(raw.snippet || "").slice(0, 300), text, aus: (raw.labelIds || []).includes("SENT"),
        anh: (m.attachments || []).map((a: any) => ({ name: a.filename, mime: a.mimeType, size: a.size })),
        link: m.viewUrl,
      };
      erg.neu++; if (z.id) { erg.zugeordnet++; geaendert.add(z.id); } else if (system) erg.ignoriert = (erg.ignoriert || 0) + 1; else erg.offen++;
      if (erg.beispiele.length < 15) erg.beispiele.push({ betreff: doc.betreff.slice(0, 70), auftrag: z.id ? (orders[z.id]?.nr || z.id) : "–", grund: z.grund });
      if (!probe) await setDoc(db, "mails", did, doc);
      if (!probe && !doc.aus) { try { if (await subRechnungMerken(db, z.id, m, orders)) erg.subRechnungen = (erg.subRechnungen || 0) + 1; } catch (e) { console.error("Sub-Rechnung", e); } }
      if (!probe && z.id && !doc.aus) {
        try { if (await abnahmeWeiterleiten(db, z.id, m)) { erg.abnahmen = (erg.abnahmen || 0) + 1; continue; } } catch (e) { console.error("Sichtabnahme weiterleiten", e); }
        const frisch = doc.datum > Date.now() - 864e5; let korr = false;
        try { korr = await korrekturVormerken(db, z.id, m, frisch); } catch (e) { console.error("Korrektur", e); }
        if (korr) erg.korrekturen = (erg.korrekturen || 0) + 1;
        // automatische Mails von meta (Abrechnung, Zusage) haben eigene Meldungen
        else if (frisch && !/jd\.brueder\.meta@/i.test(m.sender) && !/^\s*(Montageabrechnung|Bestätigung Ihrer Montagezusage|Widerruf)/i.test(doc.betreff)) neueMails.push(doc);
      }
    }
    // Verlauf nachträglich zugeordnet (z. B. Antwort mit Nummer): ältere offene Mails im selben Verlauf mitnehmen
    if (verlauf && !probe) for (const [id, d] of vorhanden) if (d && !d.auftragId && d.zuordnung !== "ignoriert") { await updDoc(db, "mails", id as string, { auftragId: verlauf, zuordnung: "auto", grund: "Verlauf" }); geaendert.add(verlauf); }
    st.threads[t.id] = t.historyId;
  }
  if (probe) return erg;
  // Unterschriebene Sichtabnahmen, die schon im Postfach liegen, aber noch nicht an meta gingen (jede Mail nur einmal prüfen)
  { st.abn = st.abn || {}; let n = 0;
    const { data } = await db.from("docs").select("id,data").eq("col", "mails").like("id", "m_%").neq("data->>auftragId", "").eq("data->>aus", "false")
      .or("data->>betreff.ilike.*Zustandsfeststellung*,data->>betreff.ilike.*Sichtabnahme*,data->>betreff.ilike.*Unterschrift*,data->>betreff.ilike.*gegengezeichnet*").order("updated_at", { ascending: false }).limit(200);
    for (const r of data || []) {
      const d = r.data || {}; if (st.abn[d.msgId] || (d.datum || 0) < Date.now() - 45 * 864e5 || Date.now() > ende || n >= 5) continue;
      if (!(d.anh || []).some((a: any) => /pdf/i.test(a.mime || "") || /\.pdf$/i.test(a.name || ""))) { st.abn[d.msgId] = 1; continue; }
      try { if (await abnahmeWeiterleiten(db, d.auftragId, message(await gmail(`messages/${encodeURIComponent(d.msgId)}?format=full`)))) erg.abnahmen = (erg.abnahmen || 0) + 1; st.abn[d.msgId] = 1; n++; }
      catch (e) { console.error("Sichtabnahme nachholen", e); }
    }
  }
  // offene Mails erneut prüfen (z. B. Auftrag erst später angelegt) – nur Datenbank, kein Gmail
  { const { data } = await db.from("docs").select("id,data").eq("col", "mails").like("id", "m_%").eq("data->>auftragId", "").neq("data->>zuordnung", "ignoriert").limit(300);
    for (const r of data || []) { const d = r.data || {}; const m = { subject: d.betreff, sender: d.von, to: d.an, plaintextBody: d.text || "" };
      if (mailIstSystem(m)) { await updDoc(db, "mails", r.id, { zuordnung: "ignoriert", grund: "App-/Google-Mail" }); continue; }
      const z = auftragZuMail(m, orders, bauleiter); if (!z.id) continue;
      await updDoc(db, "mails", r.id, { auftragId: z.id, zuordnung: "auto", grund: z.grund }); geaendert.add(z.id); erg.nachgeordnet = (erg.nachgeordnet || 0) + 1; } }
  for (const d of neueMails.slice(-5)) {
    const name = String(d.von || "").replace(/<.*>/, "").replace(/"/g, "").trim() || d.von, o = orders[d.auftragId] || {};
    await pushSenden(db, await chefIds(db), { titel: `Neue Mail zu ${o.nr || d.auftragId}`, text: `${name}: ${cleanSubject(d.betreff)}`.slice(0, 160), url: APP_URL + "#a-" + encodeURIComponent(d.auftragId) }).catch((e) => console.error(e));
  }
  // einmalig: offene Abrechnungen der letzten 30 Tage auf schon eingegangene Korrekturen prüfen (ohne Meldung)
  if (!st.korrektur && !erg.rest) {
    const { data } = await db.from("docs").select("id,data").eq("col", "mails").like("id", "m_%").neq("data->>auftragId", "").ilike("data->>betreff", "%abrechnung%");
    const l = (data || []).filter((r: any) => !r.data?.aus && (r.data?.datum || 0) > Date.now() - 30 * 864e5).sort((a: any, b: any) => a.data.datum - b.data.datum);
    for (const r of l) {
      const d = r.data, f = await getDoc(db, "finanzen", d.auftragId); if (!f || !["offen", "freigegeben", undefined, ""].includes(f.rechnungStatus)) continue;
      if (!korrekturLesen({ subject: d.betreff, sender: d.von, plaintextBody: d.text, attachments: (d.anh || []).map((a: any) => ({ filename: a.name, mimeType: a.mime })) })) continue;
      try { if (await korrekturVormerken(db, d.auftragId, message(await gmail(`messages/${encodeURIComponent(d.msgId)}?format=full`)), false)) erg.korrekturen = (erg.korrekturen || 0) + 1; } catch (e) { console.error("Korrektur", e); }
    }
    st.korrektur = true;
  }
  let altBis = 0;
  if (!st.eingang) { // einmalig: neueste eingegangene Mail an jedem Auftrag merken; was älter als 3 Tage ist, gilt als gelesen
    const { data } = await db.from("docs").select("aid:data->>auftragId").eq("col", "mails").like("id", "m_%").neq("data->>auftragId", "");
    (data || []).forEach((r: any) => geaendert.add(r.aid)); st.eingang = true; altBis = Date.now() - 3 * 864e5;
  }
  if (!st.gezaehlt) { // einmalig: alle Aufträge mit Mails zählen
    const { data } = await db.from("docs").select("aid:data->>auftragId").eq("col", "mails").like("id", "m_%").neq("data->>auftragId", "");
    (data || []).forEach((r: any) => geaendert.add(r.aid)); st.gezaehlt = true;
  }
  await mailAnzahlSetzen(db, geaendert, altBis);
  if (await mailGmailDarfLabels()) { try { erg.labels = await mailLabels(db, st, orders, ende + 20_000); } catch (e: any) { erg.labelFehler = e.message; } }
  else erg.labels = "Gmail erlaubt noch keine Ordner – einmal neu verbinden (connect-gmail.mjs)";
  await setDoc(db, "mails", "archiv", { threads: st.threads, labels: st.labels || {}, abn: st.abn || {}, gezaehlt: !!st.gezaehlt, korrektur: !!st.korrektur, eingang: !!st.eingang, am: Date.now() });
  erg.offenGesamt = await mailOffenZaehlen(db);
  return erg;
}
// Für die App (nur Inhaber): Mails eines Auftrags, offene Mails, einzelne Mail, Zuordnen
async function mailsFuer(db: any, auftragId: string) {
  const { data } = await db.from("docs").select("id,data").eq("col", "mails").eq("data->>auftragId", auftragId);
  return { mails: (data || []).map((r: any) => ({ id: r.id, ...r.data, text: undefined })).sort((a: any, b: any) => b.datum - a.datum) };
}
async function mailsOffen(db: any) {
  const { data } = await db.from("docs").select("id,data").eq("col", "mails").like("id", "m_%").eq("data->>auftragId", "").limit(200);
  return { mails: (data || []).filter((r: any) => r.data?.zuordnung !== "ignoriert").map((r: any) => ({ id: r.id, ...r.data, text: undefined })).sort((a: any, b: any) => b.datum - a.datum) };
}
async function mailText(db: any, id: string) {
  const d = await getDoc(db, "mails", id); return d ? { text: d.text || d.snippet || "" } : { fehler: "Mail nicht gefunden" };
}
async function mailZuordnen(db: any, x: any) {
  const id = String(x?.id || ""), aid = String(x?.auftragId || ""), ign = !!x?.ignorieren;
  const d = await getDoc(db, "mails", id); if (!d) return { fehler: "Mail nicht gefunden" };
  const vorher = d.auftragId || "";
  // ganzer Gesprächsverlauf wandert mit
  const { data } = await db.from("docs").select("id,data").eq("col", "mails").eq("data->>threadId", d.threadId);
  for (const r of data || []) await updDoc(db, "mails", r.id, { auftragId: ign ? "" : aid, zuordnung: ign ? "ignoriert" : aid ? "hand" : "", grund: ign ? "" : aid ? "von Hand" : "", label: null });
  await mailAnzahlSetzen(db, new Set([vorher, aid].filter(Boolean)));
  return { ok: true, anzahl: (data || []).length, offen: await mailOffenZaehlen(db) };
}
/** Rechnung stornieren: zur fertigen Lexware-Rechnung eine Rechnungskorrektur (Gutschrift) als ENTWURF anlegen –
 *  der Chef prüft und schließt sie in Lexware ab. In der App ist die Abrechnung danach wieder offen (neue Rechnung möglich). */
const LEX_GS_LINK = "https://app.lexware.de/permalink/credit-notes/edit/";
async function lexStorno(db: any, fid: string, grund: string) {
  try {
    const f = await getDoc(db, "finanzen", fid);
    if (!f) return { fehler: "Abrechnung nicht gefunden." };
    let gutschrift: any = null, entwurf = false;
    if (f.lexId) {
      const r = await lex(`/invoices/${f.lexId}`);
      if (r.voucherStatus === "draft") entwurf = true; // nur ein Entwurf: in Lexware einfach löschen
      else {
        const tag = (t: number) => new Date(t).toISOString().replace("Z", "+00:00");
        const zeilen = (mitId: boolean) => (r.lineItems || []).filter((x: any) => x.type !== "text").map((x: any) => ({
          type: mitId && x.id ? x.type : "custom", ...(mitId && x.id ? { id: x.id } : {}), name: x.name, description: x.description || "",
          quantity: x.quantity, unitName: x.unitName || "pauschal",
          unitPrice: { currency: "EUR", netAmount: x.unitPrice?.netAmount, taxRatePercentage: x.unitPrice?.taxRatePercentage ?? 19 } }));
        const body: any = { voucherDate: tag(Date.now()), address: r.address?.contactId ? { contactId: r.address.contactId } : r.address,
          lineItems: zeilen(true), totalPrice: { currency: "EUR" }, taxConditions: r.taxConditions || { taxType: "net" }, title: "Rechnungskorrektur",
          introduction: `Storno der Rechnung ${r.voucherNumber || ""}${grund ? ` – ${grund}` : ""}` };
        let g: any;
        try { g = await lex(`/credit-notes?precedingSalesVoucherId=${f.lexId}`, { method: "POST", body: JSON.stringify(body) }); }
        catch (e: any) { if (e.code !== "lex_fehler") throw e; body.lineItems = zeilen(false); g = await lex(`/credit-notes?precedingSalesVoucherId=${f.lexId}`, { method: "POST", body: JSON.stringify(body) }); }
        gutschrift = { id: g.id, link: LEX_GS_LINK + g.id };
      }
    }
    const eintrag = { am: Date.now(), grund, rechnungsNr: f.rechnungsNr || "", lexId: f.lexId || "", status: f.rechnungStatus || "", gutschriftId: gutschrift?.id || "", entwurf };
    await updDoc(db, "finanzen", fid, { rechnungStatus: "offen", lexId: null, lexAm: null, lexKunde: null, rechnungsNr: "", lexBetrag: null, erstelltAm: null, versendetAm: null, bezahltAm: null, freigegebenAm: null,
      stornos: [...(Array.isArray(f.stornos) ? f.stornos : []), eintrag].slice(-10) });
    return { ok: true, gutschrift, entwurf, link: entwurf ? LEX_LINK + f.lexId : "" };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
/** Suche: alle Rechnungen und Rechnungskorrekturen an meta-Kunden aus Lexware. Der Text jeder Rechnung (Auftrag, Ort)
 *  wird einmal gelesen und in lohn/lexindex gemerkt (nur Inhaber); danach nur Neues/Geändertes nachlesen. */
async function lexSuche(db: any) {
  try {
    const start = Date.now();
    const k = await lexKunden(db);
    const alt = ((await getDoc(db, "lohn", "lexindex")) || {}).belege || {};
    const liste: any[] = [];
    for (const c of k.alle) {
      for (let seite = 0; seite < 8; seite++) {
        const l = await lex(`/voucherlist?voucherType=invoice,creditnote&voucherStatus=any&contactId=${c.id}&size=250&page=${seite}`);
        for (const v of l.content || []) liste.push({ id: v.id, typ: v.voucherType, nr: v.voucherNumber || "", datum: v.voucherDate || "", betrag: v.totalAmount ?? null, offen: v.openAmount ?? null,
          status: v.voucherStatus || "", geaendert: v.updatedDate || "", kunde: c.name, land: c.land || "" });
        if (l.last !== false) break;
      }
    }
    const belege: Record<string, any> = {};
    let fehlen = 0;
    for (const b of liste) {
      const a = alt[b.id];
      if (a && a.geaendert === b.geaendert && a.text != null) { belege[b.id] = { ...b, text: a.text, netto: a.netto }; continue; }
      if (Date.now() - start > 70_000) { belege[b.id] = { ...b, text: a?.text ?? null, netto: a?.netto ?? null }; fehlen++; continue; }
      try { const d = await lex(`/${b.typ === "creditnote" ? "credit-notes" : "invoices"}/${b.id}`);
        const text = [d.title, d.introduction, d.remark, ...(d.lineItems || []).flatMap((x: any) => [x.name, x.description])].filter(Boolean).join(" · ").replace(/\s+/g, " ").slice(0, 700);
        belege[b.id] = { ...b, text, netto: d.totalPrice?.totalNetAmount ?? null };
      } catch (_) { belege[b.id] = { ...b, text: a?.text ?? null, netto: a?.netto ?? null }; fehlen++; }
    }
    await setDoc(db, "lohn", "lexindex", { belege, stand: Date.now() });
    return { ok: true, belege: Object.values(belege), fehlen, stand: Date.now(), kunden: k.alle.map((c: any) => c.name) };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
/** Zeitplan: Rechnungen mit Lexware-Beleg nachsehen – Entwurf fertig? Geld eingegangen? (höchstens 6 je Lauf) */
async function lexEntwuerfePruefen(db: any) {
  if (!Deno.env.get("LEXWARE_API_KEY")) return 0;
  const fin = await getCol(db, "finanzen");
  // erst Entwürfe, dann geschriebene/versendete Rechnungen (Geldeingang → „bezahlt“) – die am längsten nicht geprüften zuerst
  const offen = Object.entries(fin).filter(([, f]: any) => f?.lexId && ["freigegeben", "erstellt", "versendet"].includes(f.rechnungStatus))
    .sort(([, a]: any, [, b]: any) => (a.rechnungStatus === "freigegeben" ? 0 : 1) - (b.rechnungStatus === "freigegeben" ? 0 : 1) || (a.lexBetrag?.am || 0) - (b.lexBetrag?.am || 0)).slice(0, 6);
  let fertig = 0;
  for (const [id] of offen) { const r: any = await lexAbgleich(db, id); if (r?.ok && r.status && r.status !== "draft") fertig++; }
  return fertig;
}
/** Stand der Rechnung aus Lexware holen: sobald sie dort fertig ist, Rechnungsnummer übernehmen */
/** PDF einer festgeschriebenen Rechnung aus Lexware (Base64) */
async function lexPdf(id: string) {
  const key = Deno.env.get("LEXWARE_API_KEY");
  if (!key) throw new Error("Der Lexware-Schlüssel ist noch nicht hinterlegt.");
  const holen = async (pfad: string) => { for (let i = 0; i < 4; i++) {
      const r = await fetch(LEX_API + pfad, { headers: { Authorization: "Bearer " + key, Accept: "application/pdf" } });
      if (r.status === 429) { await warte(900 * (i + 1)); continue; }
      if (!r.ok) return null;
      const by = new Uint8Array(await r.arrayBuffer()); await warte(550);
      if (by.length < 500) return null;
      let bin = ""; for (let j = 0; j < by.length; j += 0x8000) bin += String.fromCharCode(...by.subarray(j, j + 0x8000));
      return btoa(bin); } return null; };
  // neuer Weg: /invoices/{id}/file, sonst über documentFileId (PDF wird ggf. erst erzeugt)
  for (let i = 0; i < 4; i++) {
    const direkt = await holen(`/invoices/${id}/file`); if (direkt) return direkt;
    let fileId = ""; try { fileId = (await lex(`/invoices/${id}/document`)).documentFileId || ""; } catch (_) { /* noch nicht fertig */ }
    if (fileId) { const pdf = await holen(`/files/${fileId}`); if (pdf) return pdf; }
    await warte(1500);
  }
  throw new Error("Lexware hat das PDF der Rechnung nicht geliefert – bitte gleich noch einmal senden.");
}
/** Rechnung fertig schreiben (falls noch nicht in Lexware) und an meta senden – wie bisher aus Lexware:
 *  an die Rechnungsadresse von meta, Betreff „Rechnung RE… von JD Brüder GbR“, PDF im Anhang. Testaufträge → Test-Adresse. */
async function lexSenden(db: any, fid: string) {
  try {
    let f = await getDoc(db, "finanzen", fid);
    if (!f) return { fehler: "Abrechnung nicht gefunden." };
    if (f.versand?.am) return { ok: true, schon: true, rechnungsNr: f.rechnungsNr, an: f.versand.an };
    if (f.beanstandet) return { fehler: "Die Abrechnung ist bei meta zur Korrektur – erst die korrigierte abwarten." };
    if (!f.lexId) { const r: any = await lexRechnung(db, fid, true); if (!r.ok) return r; f = await getDoc(db, "finanzen", fid); }
    const inv = await lex(`/invoices/${f.lexId}`);
    if ((inv.voucherStatus || "") === "draft") return { fehler: "Die Rechnung liegt in Lexware noch als Entwurf. Bitte dort einmal fertigstellen (nicht versenden) – danach schickt die App sie an meta.", entwurf: true, link: LEX_LINK + f.lexId };
    if (inv.voucherStatus === "voided") return { fehler: "Diese Rechnung ist in Lexware storniert." };
    // Betrag muss zur meta-Abrechnung passen (Luxemburg: netto + 17 %), sonst wird nichts gesendet
    const abgl: any = await lexAbgleich(db, fid);
    if (abgl?.fehler) return abgl;
    if (abgl?.lexBetrag && !abgl.lexBetrag.passt) return { fehler: "Der Betrag in Lexware passt nicht zur meta-Abrechnung – nicht gesendet. Bitte die Rechnung prüfen.", lexBetrag: abgl.lexBetrag };
    const nr = inv.voucherNumber || f.rechnungsNr || "";
    const datum = datumDE(inv.voucherDate);
    const { an, test, betreff, body } = await rechnungMail(db, f, fid, nr, datum);
    const pdf = await lexPdf(f.lexId);
    const gesendet = await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: an, subject: betreff, body, attachments: [{ filename: `Rechnung_${nr}_${datum}.pdf`, mimeType: "application/pdf", content: pdf }] }) }) });
    const jetzt = Date.now();
    await updDoc(db, "finanzen", fid, { rechnungStatus: "versendet", versendetAm: jetzt, rechnungsNr: nr, versand: { am: jetzt, an, nr, mailId: gesendet?.id || "", test } });
    return { ok: true, rechnungsNr: nr, an, test, lexBetrag: abgl?.lexBetrag || null, brutto: Number(inv.totalPrice?.totalGrossAmount) || null };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
/** Test: eine fertige Rechnung aus Lexware genau so, wie meta sie bekäme, nur an das eigene JD-Brüder-Postfach – ändert nichts am Stand */
async function lexTestSenden(lexId: string) {
  try {
    const inv = await lex(`/invoices/${encodeURIComponent(lexId)}`);
    if ((inv.voucherStatus || "") === "draft") return { fehler: "Das ist noch ein Entwurf – zum Testen eine fertige Rechnung nehmen." };
    const nr = inv.voucherNumber || "";
    const datum = new Date(inv.voucherDate || Date.now()).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric" });
    const an = (await gmail("profile")).emailAddress;
    const pdf = await lexPdf(lexId);
    const body = `TEST – diese Mail ging nur an JD Brüder, nicht an meta. So würde sie bei meta (rechnung-buha@meta.de) ankommen:\n\n-----\n\nSehr geehrte Damen und Herren,\n\nim Anhang finden Sie Ihre Rechnung ${nr} vom ${datum}.\n\nBei Fragen stehen wir Ihnen gerne zur Verfügung.\n\nMit freundlichen Grüßen\n\nJonathan & David Apelt`;
    await gmail("messages/send", { method: "POST", body: JSON.stringify({ raw: mime({ to: an, subject: `TEST – Rechnung ${nr} von JD Brüder GbR`, body, attachments: [{ filename: `Rechnung_${nr}_${datum}.pdf`, mimeType: "application/pdf", content: pdf }] }) }) });
    return { ok: true, an, rechnungsNr: nr, brutto: Number(inv.totalPrice?.totalGrossAmount) || null, netto: Number(inv.totalPrice?.totalNetAmount) || null };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
async function lexAbgleich(db: any, fid: string) {
  try {
    const f = await getDoc(db, "finanzen", fid);
    if (!f?.lexId) return { fehler: "Noch kein Entwurf in Lexware." };
    const r = await lex(`/invoices/${f.lexId}`);
    const st = r.voucherStatus || "";
    // Beträge vergleichen: Netto muss zur meta-Abrechnung passen, bei Luxemburg zusätzlich Brutto = Netto + 17 %
    const tp = r.totalPrice || {}, e = erwartetVon(f);
    const lexBetrag: any = { netto: rund2(Number(tp.totalNetAmount) || 0), brutto: rund2(Number(tp.totalGrossAmount) || 0), steuer: rund2(Number(tp.totalTaxAmount) || 0), am: Date.now(),
      erwartetNetto: e.netto, erwartetBrutto: e.brutto, satz: e.satz };
    lexBetrag.passt = Math.abs(lexBetrag.netto - e.netto) < 0.02 && (e.brutto == null || Math.abs(lexBetrag.brutto - e.brutto) < 0.02);
    if (st === "draft") { await updDoc(db, "finanzen", fid, { lexBetrag }); return { ok: true, status: st, lexBetrag }; }
    const patch: any = { rechnungsNr: r.voucherNumber || f.rechnungsNr || "", lexBetrag };
    if (f.rechnungStatus === "offen" || f.rechnungStatus === "freigegeben") { patch.rechnungStatus = "erstellt"; patch.erstelltAm = Date.now(); }
    if ((st === "paid" || st === "paidoff") && f.rechnungStatus !== "bezahlt") { patch.rechnungStatus = "bezahlt"; patch.bezahltAm = Date.now(); }
    await updDoc(db, "finanzen", fid, patch);
    return { ok: true, status: st, rechnungsNr: patch.rechnungsNr, lexBetrag };
  } catch (e: any) { return { fehler: e.message || String(e), code: e.code || "" }; }
}
