import { encodeLabelKeyword, foldKeyword } from "@muu/core/mail/labels";
import type { EmailAddress, EmailBodyPart } from "@muu/core/mail/types";

import { HOUSE_ID, NEWSLETTER } from "./parts";
import type { DemoAccount, DemoEmail, DemoMailbox, DemoServerData } from "./server";

/**
 * The invented mail of the demonstration mode.
 *
 * Every person, company and address is made up, on domains reserved for
 * examples. The text is in Spanish whatever the phone's language: it is mail,
 * and mail arrives in the language it was written in.
 */

type Person = readonly [name: string, email: string];

interface Draft {
  readonly thread?: string;
  readonly from: Person;
  readonly to?: readonly Person[];
  readonly subject: string;
  readonly body: string;
  /** Minutes before the app was opened, so the list always looks recent. */
  readonly ago: number;
  readonly box?: string;
  readonly unread?: boolean;
  readonly star?: boolean;
  readonly labels?: readonly string[];
  readonly files?: readonly (readonly [name: string, type: string, size: number])[];
  /** The message only has this HTML part; `body` is then its preview. */
  readonly html?: string;
  /** The content-id of a picture inside it. */
  readonly picture?: string;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const PDF = "application/pdf";
const SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const BOXES: readonly DemoMailbox[] = [
  { id: "inbox", name: "INBOX", role: "inbox" },
  { id: "archive", name: "Archive", role: "archive" },
  { id: "drafts", name: "Drafts", role: "drafts" },
  { id: "sent", name: "Sent", role: "sent" },
  { id: "junk", name: "Junk", role: "junk" },
  { id: "trash", name: "Trash", role: "trash" },
  { id: "snoozed", name: "Snoozed", role: null },
];

const address = ([name, email]: Person): EmailAddress => ({ name, email });

function build(prefix: string, me: Person, drafts: readonly Draft[], now: number): DemoEmail[] {
  return drafts.map((draft, index) => {
    const id = `${prefix}${index + 1}`;
    const type = draft.html !== undefined ? "text/html" : "text/plain";
    const part = (over: Partial<EmailBodyPart>): EmailBodyPart => ({
      partId: null,
      blobId: null,
      size: 0,
      name: null,
      type,
      charset: "utf-8",
      disposition: null,
      cid: null,
      language: null,
      location: null,
      ...over,
    });
    const body = part({ partId: "1", size: draft.body.length });
    const keywords: Record<string, boolean> = {};
    if (draft.unread !== true) keywords.$seen = true;
    if (draft.star === true) keywords.$flagged = true;
    if (draft.box === "drafts") keywords.$draft = true;
    for (const label of draft.labels ?? []) keywords[foldKeyword(encodeLabelKeyword(label))] = true;
    const at = `${new Date(now - draft.ago * 60_000).toISOString().slice(0, 19)}Z`;
    return {
      id,
      blobId: `blob-${id}`,
      threadId: draft.thread === undefined ? `t-${id}` : `t-${prefix}-${draft.thread}`,
      mailboxIds: { [draft.box ?? "inbox"]: true },
      keywords,
      size: draft.body.length + 900,
      receivedAt: at,
      sentAt: at,
      messageId: [`${id}@example.com`],
      from: [address(draft.from)],
      to: (draft.to ?? [me]).map(address),
      cc: null,
      bcc: null,
      replyTo: null,
      subject: draft.subject,
      preview: draft.body.replace(/^>.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 256),
      hasAttachment: (draft.files ?? []).length > 0,
      bodyValues: {
        "1": { value: draft.html ?? draft.body, isEncodingProblem: false, isTruncated: false },
      },
      textBody: [body],
      htmlBody: [body],
      attachments: [
        ...(draft.files ?? []).map(([name, fileType, size], n) =>
          part({ blobId: `blob-${id}-${n}`, name, type: fileType, size, disposition: "attachment", charset: null }),
        ),
        ...(draft.picture === undefined
          ? []
          : [part({ blobId: `blob-${id}-picture`, name: "casa.png", type: "image/png", size: 1500, disposition: "inline", cid: draft.picture, charset: null })]),
      ],
    };
  });
}

const ANA: Person = ["Ana Quiroga", "ana@aurora.example.com"];
const LUCIA: Person = ["Lucía Ferreyra", "lucia@example.com"];
const TOMAS: Person = ["Tomás Rivero", "tomas@imprenta.example.com"];
const MARINA: Person = ["Marina Solís", "marina@example.com"];
const JULIAN: Person = ["Julián Paz", "julian@example.com"];
const CARLA: Person = ["Carla Méndez", "carla@example.com"];
const CORRALON: Person = ["Corralón San Martín", "ventas@corralon.example.com"];
const NICOLAS: Person = ["Nicolás Duarte", "nicolas@example.com"];
const VALERIA: Person = ["Valeria Ríos", "valeria@example.com"];
const BIBLIOTECA: Person = ["Biblioteca Popular", "agenda@biblioteca.example.org"];

const AURORA_MAIL: readonly Draft[] = [
  {
    thread: "planos",
    from: ANA,
    to: [LUCIA, TOMAS],
    subject: "Planos de la casa Rivas",
    body: "¿Podés mover la escalera hacia el patio?\n\nMe parece que el comedor lo agradece.\n\nAna",
    ago: 20 * HOUR,
    box: "sent",
  },
  {
    thread: "planos",
    from: TOMAS,
    to: [ANA, LUCIA],
    subject: "Re: Planos de la casa Rivas",
    body: "Por mí está perfecto, avancemos.\n\nTomás",
    ago: 92,
  },
  {
    thread: "planos",
    from: LUCIA,
    to: [ANA, TOMAS],
    subject: "Re: Planos de la casa Rivas",
    body: "Hola Ana:\n\nTe mando la versión 3, con la escalera corrida hacia el patio. Así el comedor gana casi un metro y entra la mesa que querían.\n\nSi te cierra, el lunes se la llevo a la familia Rivas.\n\nUn abrazo,\nLucía\n\nEl martes Ana Quiroga escribió:\n> ¿Podés mover la escalera hacia el patio?\n>\n> Me parece que el comedor lo agradece.\n>\n> Ana",
    ago: 6,
    unread: true,
    files: [
      ["planta-v3.pdf", PDF, 1_840_000],
      ["corte-A.pdf", PDF, 960_000],
    ],
  },
  {
    from: TOMAS,
    subject: "Presupuesto de imprenta",
    body: "Avanzamos con la opción de 300 ejemplares.\n\nEntregamos el jueves 7. Si querés cambiar el papel de la tapa, avisame antes del lunes.\n\nTomás",
    ago: 32,
    unread: true,
    labels: ["Clientes"],
  },
  {
    thread: "fotos",
    from: MARINA,
    subject: "Fotos de la obra",
    body: "Hoy paso a la tarde y saco las del frente. ¿Querés también las del patio?",
    ago: 26 * HOUR,
  },
  {
    thread: "fotos",
    from: ANA,
    to: [MARINA],
    subject: "Re: Fotos de la obra",
    body: "¡Sí, por favor! Y si podés, alguna desde la vereda de enfrente.",
    ago: 25 * HOUR,
    box: "sent",
  },
  {
    thread: "fotos",
    from: MARINA,
    subject: "Re: Fotos de la obra",
    body: "Subí la carpeta completa, hay algunas muy buenas.\n\nLa 14 y la 22 me gustan para la web.\n\nMarina",
    ago: 79,
    star: true,
  },
  {
    from: BIBLIOTECA,
    subject: "Tu charla del viernes",
    body: "Ya tenemos el salón y el proyector reservados.\n\nTe esperamos a las 18 para probar el sonido. La charla empieza a las 18:30.",
    ago: 104,
    unread: true,
  },
  {
    from: JULIAN,
    subject: "¿Almorzamos el martes?",
    body: "Conozco un lugar nuevo cerca de la plaza.\n\nTienen patio y no hace falta reservar. ¿A las 13?",
    ago: 21 * HOUR,
  },
  {
    from: CARLA,
    subject: "Contrato firmado",
    body: "Adjunto el PDF con las dos firmas.\n\nGuardá una copia; el original queda en el estudio.",
    ago: 22 * HOUR,
    labels: ["Obras"],
    files: [["contrato-firmado.pdf", PDF, 412_000]],
  },
  {
    from: CORRALON,
    subject: "Entrega confirmada para el lunes",
    body: "Pasamos entre las 8 y las 10.\n\nNecesitamos lugar para estacionar el camión en la puerta.",
    ago: 23 * HOUR,
  },
  {
    from: NICOLAS,
    subject: "Ideas para la muestra",
    body: "Pensé en tres ejes: agua, ruta y mercado.\n\nCada uno en una sala. El de la ruta puede llevar los planos viejos que encontraste.",
    ago: 2 * DAY + 90,
    star: true,
  },
  {
    from: VALERIA,
    subject: "Medidas del local",
    body: "Son 6 por 11, con entrepiso.\n\nEl techo tiene 4,20 en la parte más alta.",
    ago: 2 * DAY + 200,
  },
  {
    from: LUCIA,
    subject: "Materiales para la fachada",
    body: "Va la planilla con los precios nuevos.\n\nEl ladrillo visto bajó un poco. La chapa sigue igual.",
    ago: 7 * DAY,
    files: [["materiales.xlsx", SHEET, 38_000]],
  },
  {
    from: ["Boletín de diseño", "boletin@revista.example.org"],
    subject: "Cinco casas con patio",
    body: "Cinco casas con patio. La selección de diciembre.",
    html: NEWSLETTER,
    picture: HOUSE_ID,
    ago: 3 * DAY,
  },
  {
    from: MARINA,
    subject: "Llaves del depósito",
    body: "Las dejé en la recepción, en un sobre con tu nombre.",
    ago: 30 * HOUR,
    box: "snoozed",
  },
  {
    from: ANA,
    to: [["Familia Rivas", "rivas@example.com"]],
    subject: "Visita a la obra",
    body: "Buen día:\n\nLes propongo ir juntos el sábado a las 10.",
    ago: 3 * HOUR,
    box: "drafts",
  },
  {
    from: ANA,
    to: [CORRALON],
    subject: "Pedido de cemento",
    body: "Hola, ¿me pasan precio por 40 bolsas?",
    ago: 5 * HOUR,
    box: "drafts",
  },
  {
    from: ANA,
    to: [VALERIA],
    subject: "Re: Medidas del local",
    body: "¡Buenísimo! Con eso ya puedo dibujar la planta.",
    ago: 2 * DAY,
    box: "sent",
  },
  {
    from: ["Premios Increíbles", "hola@premios.example.net"],
    subject: "Usted ha sido elegido",
    body: "Responda hoy mismo para recibir su premio.",
    ago: 9 * HOUR,
    box: "junk",
    unread: true,
  },
];

const LITORAL_ME: Person = ["Ana Quiroga", "ana@litoral.example.com"];

const LITORAL_MAIL: readonly Draft[] = [
  {
    from: ["Gabriel Rossi", "gabriel@example.com"],
    subject: "Pedido de semillas: falta tu visto",
    body: "Si sale hoy, llega antes del fin de semana largo.\n\nSon 40 bolsas, al mismo precio que en octubre.",
    ago: 9,
    unread: true,
  },
  {
    from: ["Silvina Ojeda", "silvina@example.com"],
    subject: "Acta de la reunión del martes",
    body: "Quedó pendiente quién lleva las llaves.\n\nEl resto se aprobó como estaba.",
    ago: 54,
    unread: true,
  },
  {
    from: ["Fletes Medina", "fletes@medina.example.com"],
    subject: "Camión confirmado",
    body: "Salimos a las 6 desde el galpón.\n\nVa el remito adjunto.",
    ago: 21 * HOUR + 10,
    files: [["remito-0412.pdf", PDF, 88_000]],
  },
  {
    from: LITORAL_ME,
    to: [["Silvina Ojeda", "silvina@example.com"]],
    subject: "Orden del día",
    body: "Va el borrador. Sumá lo que falte.",
    ago: 3 * DAY,
    box: "sent",
  },
];

/**
 * Older mail, enough to scroll for a while: a list that is only ever seen with
 * ten rows says nothing about how it behaves on a modest phone.
 */
function olderMail(count: number): Draft[] {
  const people = [LUCIA, TOMAS, MARINA, JULIAN, CARLA, CORRALON, NICOLAS, VALERIA, BIBLIOTECA];
  const subjects = [
    ["Avance de la semana", "Terminamos la platea y empezamos con los muros del fondo."],
    ["Factura de noviembre", "Te la mando de nuevo, la anterior tenía mal la fecha."],
    ["Turno en la municipalidad", "Conseguí para el miércoles a las 9. Hay que llevar los originales."],
    ["Muestras de cerámica", "Llegaron tres colores. El más claro queda mejor con la luz del patio."],
    ["Cambio de horario", "¿Podemos pasar la reunión para las 15? Se me superpone otra."],
    ["Lista de invitados", "Somos veintidós. Faltan confirmar dos personas."],
    ["Presupuesto de pintura", "Incluye dos manos y el sellador. No incluye el andamio."],
  ] as const;
  const labels = [[], [], ["Obras"], [], ["Clientes"], [], [], []] as const;
  return Array.from({ length: count }, (_, i) => {
    const [subject, body] = subjects[i % subjects.length] ?? subjects[0];
    return {
      from: people[(i * 5) % people.length] ?? LUCIA,
      subject,
      body,
      ago: 8 * DAY + i * 7 * HOUR,
      star: i % 17 === 3,
      labels: labels[i % labels.length] ?? [],
      ...(i % 9 === 4 ? { files: [["detalle.pdf", PDF, 120_000 + i * 1000]] as const } : {}),
    };
  });
}

const account = (
  id: string,
  me: Person,
  drafts: readonly Draft[],
  now: number,
  extra: Partial<DemoAccount> = {},
): DemoAccount => ({
  id,
  address: me[1],
  ownerName: me[0],
  mailboxes: BOXES,
  emails: build(`${id}-`, me, drafts, now),
  submissions: [],
  prefs: {},
  ...extra,
});

export function demoServers(now: number, olderCount = 300): readonly DemoServerData[] {
  return [
    {
      origin: "https://correo.aurora.example.com",
      username: ANA[1],
      branding: { name: "Aurora Arquitectura", colors: { primary: "#a63f0c", onPrimary: "#ffffff" } },
      accounts: [
        account("aurora", ANA, [...AURORA_MAIL, ...olderMail(olderCount)], now, {
          mailboxes: [...BOXES, { id: "proveedores", name: "Proveedores", role: null }],
          prefs: {
            labels: {
              [encodeLabelKeyword("Clientes")]: { color: "blue", visibility: "show" },
              [encodeLabelKeyword("Obras")]: { color: "amber", visibility: "show" },
            },
          },
        }),
      ],
    },
    {
      origin: "https://correo.litoral.example.com",
      username: LITORAL_ME[1],
      branding: { name: "Cooperativa Litoral", colors: { primary: "#0b6b63", onPrimary: "#ffffff" } },
      accounts: [account("litoral", LITORAL_ME, LITORAL_MAIL, now)],
    },
  ];
}
