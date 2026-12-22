// Erzeugt die Schlüssel für Handy-Benachrichtigungen (VAPID) einer neuen Firma.
// Ausgabe: JSON { geheim: "<für das Supabase-Secret VAPID_KEYS>", oeffentlich: "<für config.js vapid>" }
import { webcrypto as c } from "node:crypto";

const paar = await c.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicKey = await c.subtle.exportKey("jwk", paar.publicKey);
const privateKey = await c.subtle.exportKey("jwk", paar.privateKey);
const roh = new Uint8Array(await c.subtle.exportKey("raw", paar.publicKey)); // 0x04 || x || y
const oeffentlich = Buffer.from(roh).toString("base64url");
process.stdout.write(JSON.stringify({ geheim: JSON.stringify({ publicKey, privateKey }), oeffentlich }));
