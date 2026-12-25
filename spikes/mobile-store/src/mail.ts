import type { Value } from "./engines";

/**
 * Invented mail, the same on every phone: words with the frequencies and the
 * accents of Spanish, and nobody's messages.
 */
const COMMON =
  "de la que el en y a los se del las un por con no una su para es al lo como más pero sus le ya o este sí porque esta entre cuando muy sin sobre también me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto mí antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo nosotros".split(" ");
const OWN =
  "reunión factura presupuesto pedido entrega confirmación información dirección teléfono contraseña atención gestión administración revisión versión adjunto documento contrato cliente proveedor pago crédito débito número código artículo página área técnico jurídico económico público próximo último miércoles sábado año mañana niño señor señora compañía envío avión camión estación habitación reservación inscripción invitación publicación producción educación evaluación aprobación cancelación suscripción notificación actualización configuración instalación corazón jardín canción lápiz árbol fácil difícil útil móvil común según después además aún quizás jamás interés inglés francés café bebé menú vergüenza pingüino bilingüe lingüística".split(" ");
const STARTS = "ca me pro tra con des per ma se to ri lu pa co fi gra ble no vi sa".split(" ");
const MIDDLES = "ra men ti ci do la ve ni cu ma re lo sti ta bi".split(" ");
const ENDS = "ción dor miento do da s ico able al ez án ero ista mos rá ble".split(" ");
const NAMES = "Ana Luis María José Lucía Martín Sofía Andrés Inés Tomás Raúl Belén Joaquín Mónica Iván Óscar Verónica Hernán Zoé Íñigo".split(" ");
const FAMILY = "Pérez García López Núñez Muñoz Gómez Díaz Sánchez Rodríguez Fernández Peña Ibáñez Suárez Benítez Agüero Ríos".split(" ");

/** mulberry32 */
function dice(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RARE: readonly string[] = STARTS.flatMap((a) => MIDDLES.flatMap((b) => MIDDLES.slice(0, 5).flatMap((c) => ENDS.map((d) => a + b + c + d))));

function word(random: () => number): string {
  const kind = random();
  if (kind < 0.45) return COMMON[Math.floor(random() ** 2 * COMMON.length)] ?? "";
  if (kind < 0.7) return OWN[Math.floor(random() ** 1.5 * OWN.length)] ?? "";
  return RARE[Math.floor(random() ** 3 * RARE.length)] ?? "";
}

const words = (random: () => number, count: number): string => Array.from({ length: count }, () => word(random)).join(" ");

export const START = 1_600_000_000;
const STEP = 1_800;
/** Room for a million messages in the same second, and still an exact number in JavaScript. */
export const pkOf = (seconds: number, n: number): number => seconds * 1_048_576 + (n % 1_048_576);

export interface Message {
  readonly pk: number;
  readonly id: string;
  readonly thread: string;
  readonly mailbox: number;
  readonly flags: number;
  readonly fromName: string;
  readonly fromEmail: string;
  readonly subject: string;
  readonly preview: string;
  readonly rest: string;
  readonly blob: string;
  readonly text: string | undefined;
  readonly html: string | undefined;
}

/** Message number `n`, older first. Bodies only for the last `bodies` of `total`. */
export function message(n: number, total: number, bodies: number): Message {
  const random = dice(n * 7919 + 17);
  const thread = random() < 0.35 && n > 40 ? n - 1 - Math.floor(random() * 40) : n;
  const name = `${NAMES[Math.floor(random() * NAMES.length)]} ${FAMILY[Math.floor(random() * FAMILY.length)]}`;
  const email = `${name.normalize("NFD").replace(/[^a-z ]/gi, "").toLowerCase().replace(" ", ".")}@example.com`;
  const place = random();
  const text = n >= total - bodies ? words(random, 60 + Math.floor(random() * 340)) : undefined;
  const preview = text === undefined ? words(random, 22) : text.slice(0, 140);
  return {
    pk: pkOf(START + n * STEP, n),
    id: `e${n.toString(36)}`,
    thread: `t${thread.toString(36)}`,
    // Inbox, archive, sent, and eight folders.
    mailbox: place < 0.4 ? 1 : place < 0.7 ? 2 : place < 0.8 ? 3 : 4 + Math.floor(random() * 8),
    flags: (random() < 0.93 ? 1 : 0) | (random() < 0.03 ? 2 : 0) | (random() < 0.2 ? 4 : 0),
    fromName: name,
    fromEmail: email,
    subject: words(random, 3 + Math.floor(random() * 7)),
    preview,
    rest: JSON.stringify({ to: [{ name: null, email: "yo@example.com" }], messageId: [`${n}.${Math.floor(random() * 1e9)}@example.com`] }),
    blob: Array.from({ length: 8 }, () => Math.floor(random() * 0xffffffff).toString(16).padStart(8, "0")).join(""),
    text,
    html:
      text === undefined
        ? undefined
        : `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">${text
            .split(" y ")
            .map((part) => `<p style="margin:0 0 12px 0;line-height:1.5"><span style="mso-fareast-language:ES">${part}</span></p>`)
            .join("")}</div>`,
  };
}

export const SCHEMA: readonly string[] = [
  `CREATE TABLE message (
     pk INTEGER PRIMARY KEY, account INTEGER NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, mailbox INTEGER NOT NULL,
     flags INTEGER NOT NULL, from_name TEXT, from_email TEXT, subject TEXT, preview TEXT, rest TEXT NOT NULL, blob TEXT NOT NULL)`,
  "CREATE UNIQUE INDEX message_id ON message (account, id)",
  "CREATE INDEX message_thread ON message (account, thread)",
  "CREATE INDEX message_place ON message (mailbox, pk)",
  // One row for each conversation in each folder: what the list walks.
  `CREATE TABLE convo (
     mailbox INTEGER NOT NULL, latest INTEGER NOT NULL, account INTEGER NOT NULL, thread TEXT NOT NULL,
     count INTEGER NOT NULL, unread INTEGER NOT NULL, starred INTEGER NOT NULL,
     PRIMARY KEY (mailbox, latest)) WITHOUT ROWID`,
  "CREATE INDEX convo_thread ON convo (account, thread)",
  "CREATE TABLE body (pk INTEGER PRIMARY KEY, html TEXT NOT NULL, text TEXT NOT NULL)",
  `CREATE VIRTUAL TABLE words USING fts5 (
     subject, people, content, content='', contentless_delete=1,
     tokenize="unicode61 remove_diacritics 2")`, // secret-guard:allow (an FTS5 option)
];

export const INSERT_MESSAGE =
  "INSERT INTO message (pk, account, id, thread, mailbox, flags, from_name, from_email, subject, preview, rest, blob) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

export const rowOf = (m: Message): readonly Value[] => [
  m.pk, m.id, m.thread, m.mailbox, m.flags, m.fromName, m.fromEmail, m.subject, m.preview, m.rest, m.blob,
];

/** A page of messages in one parameter: one trip to the other side, whatever its size. */
export const INSERT_PAGE = `INSERT INTO message (pk, account, id, thread, mailbox, flags, from_name, from_email, subject, preview, rest, blob)
  SELECT value->>0, 1, value->>1, value->>2, value->>3, value->>4, value->>5, value->>6, value->>7, value->>8, value->>9, value->>10
    FROM json_each(?)`;
export const INSERT_BODIES = "INSERT INTO body (pk, html, text) SELECT value->>0, value->>1, value->>2 FROM json_each(?)";
export const INSERT_WORDS =
  "INSERT INTO words (rowid, subject, people, content) SELECT value->>0, value->>1, value->>2, value->>3 FROM json_each(?)";
export const wordsOf = (m: Message): readonly Value[] => [m.pk, m.subject, `${m.fromName} ${m.fromEmail}`, m.text ?? m.preview];

/** The conversations that changed, counted again from their messages. */
export const FORGET_CONVOS = "DELETE FROM convo WHERE account = 1 AND thread IN (SELECT value FROM json_each(?))";
export const COUNT_CONVOS = `INSERT INTO convo (mailbox, latest, account, thread, count, unread, starred)
  SELECT m.mailbox, max(m.pk), 1, t.thread, t.count, t.unread, t.starred
    FROM (SELECT thread, count(*) AS count, max(1 - (flags & 1)) AS unread, max(flags >> 1 & 1) AS starred
            FROM message WHERE account = 1 AND thread IN (SELECT value FROM json_each(?)) GROUP BY thread) t
   CROSS JOIN message m ON m.account = 1 AND m.thread = t.thread
   GROUP BY m.mailbox, t.thread`;

export const LIST = `SELECT c.latest, c.thread, c.count, c.unread, c.starred, m.id, m.flags, m.from_name, m.from_email, m.subject, m.preview, m.rest
  FROM convo c JOIN message m ON m.pk = c.latest
 WHERE c.mailbox = ? AND c.latest < ? ORDER BY c.latest DESC LIMIT 40`;
/** Who took part in those conversations: a row of the list names them. */
export const MEMBERS = "SELECT thread, pk, from_name, from_email, flags FROM message WHERE account = 1 AND thread IN (SELECT value FROM json_each(?)) ORDER BY pk";
/** The same screen without the table of conversations. */
export const LIST_GROUPED = `SELECT max(m.pk) AS latest, m.thread, m.id, m.subject, m.preview, m.from_name
  FROM message m WHERE m.mailbox = ? AND m.pk < ? GROUP BY m.thread ORDER BY latest DESC LIMIT 40`;
export const COUNTS = "SELECT mailbox, count(*) AS conversations, sum(unread) AS unread FROM convo GROUP BY mailbox";
/** The newest first: the row number is the date. */
export const SEARCH = `SELECT m.pk, m.id, m.from_name, m.subject, m.preview FROM words w JOIN message m ON m.pk = w.rowid
 WHERE words MATCH ? ORDER BY w.rowid DESC LIMIT 50`;
export const SEARCH_RANKED = `SELECT m.pk, m.id, m.from_name, m.subject, m.preview FROM words w JOIN message m ON m.pk = w.rowid
 WHERE words MATCH ? ORDER BY w.rank LIMIT 50`;
