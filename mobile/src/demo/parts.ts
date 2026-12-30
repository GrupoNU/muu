/**
 * What the demonstration's messages bring: one with a design, its picture, and
 * the files, that are all the same page.
 */

/** A drawing of a house with a tree, 480 by 200. */
const HOUSE =
  "iVBORw0KGgoAAAANSUhEUgAAAeAAAADIBAMAAADCci9JAAAAElBMVEXW6PPJazx6OySKqFrz48NNejqA8i17AAACG0lEQVR42u3czW0UQRCA0W" +
  "UlB4BEAKhSIAUC4NL5p8IBkMDy/Hb1bBfzvqu9kp+qpLXX3fN4SJIkSZIkSZIkSZIkSZIkSZIkSZIk6QU942x38xYVd3jj6828FcUR9xJH3Esc" +
  "UUHcfvdjCu9wcfurTvIzBxyXeTvFWd6h4tbSxHnegeLW0sSZ3mHi1tLEud5B4rePwG0K7xDxx95T4nzvCPGC98xSD/Dmvx0vDfjEiCMqiBe9h0" +
  "ccUUG8POCjI44oIV7xHhtxRAnx2oAPjTiihnjVe2DEz7HgmA082psmXt/o3Ts93psl3vDuHPEV3iRxCvgab4p4a6N37fRV3gxxBvg6b4J407tj" +
  "py/09r8dJ4AjCom3N3pzpyMqifvBEaXEO7zrOx1RS9wLjigm7gQ/XwOOF670nz59Ht8lv2ft/fsBGBgYGBgYGBgYGBgYGBh4WvDtPvEATgB/+f" +
  "5P737od1/d8S3Ar/5XC/DU4EfSRgNPC37L2WjgacFJx5aA5wUnncSrA046awk8LzjnvHQhcM6J+ErglDsPlcApt1pKgTPuLZUCZ9xMqwVOuHtY" +
  "C5xwu7QYuP/+cDVw9w3xcuDeZwDUA3c+5WHvB/E7wEM/iF8SH74qXRHc9aSWmuBfB6BPvRAYGBgYGBgYGBgYGBgYGBgYGBgYGHixbzcLGBgYGB" +
  "gYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj4v+wnUPn9CvUF8z4AAAAASUVORK5CYII=";

export const HOUSE_ID = "casa@revista.example.org";

/** Written as newsletters are: tables of 600 pixels, and everything in its place by hand. */
export const NEWSLETTER = `
<table width="100%" bgcolor="#f3efe8" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:16px 0">
<table width="600" bgcolor="#ffffff" cellpadding="0" cellspacing="0" style="border-radius:10px">
<tr><td><img src="cid:${HOUSE_ID}" width="600" height="250" alt="Una casa con patio" style="display:block"></td></tr>
<tr><td style="padding:24px 24px 8px;font-family:Georgia,serif">
<h1 style="margin:0 0 10px;font-size:26px;line-height:32px;color:#1f1a14">Cinco casas con patio</h1>
<p style="margin:0 0 14px;font-size:16px;line-height:25px;color:#4a4238">La selecci&oacute;n de diciembre: cinco casas donde todo pasa alrededor del patio. Dos se pueden visitar este s&aacute;bado.</p></td></tr>
<tr><td style="padding:0 24px 24px"><a href="https://example.org/casas" style="display:inline-block;background:#8a4b2a;color:#ffffff;padding:12px 24px;border-radius:22px;text-decoration:none;font-family:Arial,sans-serif;font-size:15px">Ver las cinco</a></td></tr>
<tr><td align="center" style="padding:14px 24px 20px;border-top:1px solid #e8e0d4;font-family:Arial,sans-serif;font-size:12px;color:#8c8375">Bolet&iacute;n de dise&ntilde;o &middot; <a href="https://example.org/baja" style="color:#8c8375">Dejar de recibirlo</a></td></tr>
</table></td></tr></table>`;

const PAGE =
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 420 300]/Contents 4 0 R/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>>>endobj\n" +
  "4 0 obj<</Length 58>>stream\nBT /F 20 Tf 60 150 Td (Un documento de demostracion) Tj ET\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF";

/** As large as its message says, which the app looks at: a picture ends where it says, and a page has a comment. */
export function demoPart(type: string, size: number): ArrayBuffer {
  const picture = type.startsWith("image/");
  const text = picture ? atob(HOUSE) : PAGE;
  const left = Math.max(size - text.length, 0);
  const [first = "", ...rest] = text.split("\n");
  const whole = picture ? text.padEnd(size, "\0") : left < 2 ? text : [first, `%${" ".repeat(left - 2)}`, ...rest].join("\n");
  return Uint8Array.from(whole, (char) => char.charCodeAt(0)).buffer;
}
