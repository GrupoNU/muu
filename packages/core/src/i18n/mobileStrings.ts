/**
 * The strings only the phone app shows.
 *
 * A table of its own, next to `strings.ts`, so that the PWA does not download
 * text it never displays. The rules are the same ones, enforced the same way:
 * flat keys, functions where a value has parameters, and a Spanish table typed
 * by the English one, so that a missing translation does not compile. A key
 * lives in one of the two tables, never in both (mobileStrings.test.ts).
 *
 * Whatever both clients say is in `strings.ts`: verbs, folder names, errors.
 */

import type { Locale } from "./strings";

type Mobile<T> = { readonly [K in keyof T]: T[K] extends string ? string : T[K] };

const en = {
  // --- the list ---
  "phone.openMenu": "Open the menu",
  "phone.search": "Search in mail",
  "phone.compose": "Compose",
  "phone.currentAccount": (name: string): string => `Account: ${name}. Switch account`,
  "phone.allInboxes": "All inboxes",
  "phone.allMail": "All mail",
  "phone.yesterday": "yesterday",
  "phone.me": "me",
  "phone.meAlone": "Me",
  "phone.openConversation": "Opens the conversation",
  "phone.inAccount": (name: string): string => `in ${name}`,
  "phone.labelled": (names: string): string => `labels: ${names}`,
  "phone.loadingMore": "Loading older messages",
  "phone.archived": (count: number): string =>
    count === 1 ? "Conversation archived" : `${count} conversations archived`,
  "phone.trashed": (count: number): string =>
    count === 1 ? "Conversation moved to Trash" : `${count} conversations moved to Trash`,
  "phone.delete": "Delete",

  // --- nothing left to read ---
  "phone.allDone": "All caught up",
  "phone.allDoneBody": "You read everything. Nice one!",

  // --- without a connection ---
  "phone.offline": "No connection",
  "phone.offlineBody": "You can still read, search and write.",

  // --- the menu ---
  "phone.folders": "Folders",
  "phone.closeMenu": "Close the menu",
  "phone.unread": (count: number): string => `${count} unread`,
  "phone.drafts": (count: number): string => (count === 1 ? "1 draft" : `${count} drafts`),

  // --- accounts ---
  "phone.accounts": "Your accounts",
  "phone.addAccount": "Add another account",
  "phone.manageAccounts": "Accounts on this phone",
  "phone.activeAccount": "Current account",
  "phone.addTitle": "Add your account and you are set",
  "phone.addNotConnected": "Not connected yet",
  "phone.addNotConnectedBody":
    "This preview cannot add accounts. When it can, you will write your address here and sign in on your company's own page. The app never sees your password.",
  "phone.addScan": "Scan a code",
  "phone.addressPlaceholder": "name@yourcompany.com",
  "phone.continue": "Continue",
  "phone.accountSource": "Invented account, for the demonstration",
  "phone.accountCode": (code: string): string => `Status: ${code}`,

  // --- the reader ---
  "phone.back": "Back",
  "phone.previousMessages": (count: number): string => 
    count === 1 ? "earlier message" : "earlier messages",
  "phone.expandMessage": "Shows the whole message",
  "phone.collapseMessage": "Shows only the first line",
  "phone.htmlLater": "This message has formatting this preview does not show yet.",
  "phone.attachmentLater": "Attachments cannot be opened in this preview",
  "phone.conversationGone": "This conversation is no longer here",
  "phone.toAll": "Reply all",
  "phone.verbLater": (verb: string): string => `“${verb}” is not available in this preview`,
  "phone.close": "Close",
  "phone.blockSender": (name: string): string => `Block ${name}`,

  // --- the screens that only show their shape ---
  "phone.sample": "Sample screen",
  "phone.composeSample": "You can look around, but nothing is sent or saved yet.",
  "phone.composeFrom": "From",
  "phone.composeTo": "To",
  "phone.composeSubject": "Subject",
  "phone.composeBody": "Write your message",
  "phone.send": "Send",
  "phone.attach": "Attach a file",
  "phone.searchHint": "Write a name, a subject or a word.",
  "phone.searchSample": "Filters and suggestions arrive later. The search itself already works.",
  "phone.scheduledSample": "This preview does not list scheduled messages yet.",
  "phone.notificationsSample": "This is how a notification will look",
  "phone.notificationsSampleBody":
    "Only the sender and the subject, never the text. This preview does not send any.",

  // --- settings ---
  "phone.settings": "Settings",
  "phone.thisAccount": "This account",
  "phone.thisPhone": "This phone",
  "phone.switch": "Switch",
  "phone.set.notifications": "Notifications",
  "phone.set.signature": "Phone signature",
  "phone.set.offline": "Mail without a connection",
  "phone.set.offlineDays": (days: number): string => `${days} days`,
  "phone.set.images": "Show images",
  "phone.set.imagesAlways": "Always",
  "phone.set.devices": "Your devices",
  "phone.set.swipe": "When you swipe",
  "phone.set.theme": "Theme",
  "phone.set.themeSystem": "Automatic",
  "phone.set.threads": "Group replies",
  "phone.set.later": "These settings show how the app will be. They cannot be changed yet.",
  "phone.set.onComputer": "Filters and the automatic reply are changed on the computer.",

  // --- the demonstration ---
  "phone.demo": "Demonstration mode",
  "phone.demoBody":
    "The mail in this app is invented and lives in this phone's memory. Closing the app puts everything back.",
  "phone.demoOffline": "Pretend there is no connection",
  "phone.demoEmpty": "Empty the inbox",
  "phone.demoReset": "Put the invented mail back",

  // --- about ---
  "phone.about": "About",
  "phone.version": (version: string): string => `Version ${version}`,
  "phone.about.sourceBody": "The exact source of this version, open",
  "phone.about.license": "License",
  "phone.about.licenseBody": "AGPL-3.0: use it and share it",
  "phone.about.thirdParty": "Components by others",
  "phone.about.thirdPartyBody": "Their authors and licenses",
  "phone.about.privacyBody": "Nobody in the middle reads your mail",
  "phone.about.privacyText":
    "This preview talks to no server: it asks for no address, stores nothing and measures nothing. The app that connects will talk only to your own mail server, and to a relay that passes sealed notifications along without being able to open them.",
  "phone.opensBrowser": "Opens in the browser",
};

export type MobileStrings = Mobile<typeof en>;

const es: MobileStrings = {
  "phone.openMenu": "Abrir el menú",
  "phone.search": "Buscar en el correo",
  "phone.compose": "Redactar",
  "phone.currentAccount": (name: string): string => `Cuenta: ${name}. Cambiar de cuenta`,
  "phone.allInboxes": "Todas las bandejas",
  "phone.allMail": "Todos",
  "phone.yesterday": "ayer",
  "phone.me": "yo",
  "phone.meAlone": "Yo",
  "phone.openConversation": "Abre la conversación",
  "phone.inAccount": (name: string): string => `en ${name}`,
  "phone.labelled": (names: string): string => `etiquetas: ${names}`,
  "phone.loadingMore": "Cargando correos anteriores",
  "phone.archived": (count: number): string =>
    count === 1 ? "Correo archivado" : `${count} correos archivados`,
  "phone.trashed": (count: number): string =>
    count === 1 ? "Correo movido a la Papelera" : `${count} correos movidos a la Papelera`,
  "phone.delete": "Borrar",

  "phone.allDone": "Todo al día",
  "phone.allDoneBody": "Leíste todo. ¡Bien ahí!",

  "phone.offline": "Sin conexión",
  "phone.offlineBody": "Podés leer, buscar y escribir igual.",

  "phone.folders": "Carpetas",
  "phone.closeMenu": "Cerrar el menú",
  "phone.unread": (count: number): string => `${count} sin leer`,
  "phone.drafts": (count: number): string => (count === 1 ? "1 borrador" : `${count} borradores`),

  "phone.accounts": "Tus cuentas",
  "phone.addAccount": "Agregar otra cuenta",
  "phone.manageAccounts": "Cuentas en este teléfono",
  "phone.activeAccount": "Cuenta actual",
  "phone.addTitle": "Agregá tu cuenta y listo",
  "phone.addNotConnected": "Todavía no está conectado",
  "phone.addNotConnectedBody":
    "Esta muestra no puede agregar cuentas. Cuando pueda, vas a escribir tu dirección acá y a entrar en la página de tu empresa. La app nunca ve tu contraseña.",
  "phone.addScan": "Escanear un código",
  "phone.addressPlaceholder": "nombre@tuempresa.com",
  "phone.continue": "Continuar",
  "phone.accountSource": "Cuenta inventada, para la demostración",
  "phone.accountCode": (code: string): string => `Estado: ${code}`,

  "phone.back": "Volver",
  "phone.previousMessages": (count: number): string => (count === 1 ? "anterior" : "anteriores"),
  "phone.expandMessage": "Muestra el mensaje completo",
  "phone.collapseMessage": "Muestra solo el primer renglón",
  "phone.htmlLater": "Este correo tiene un formato que esta muestra todavía no muestra.",
  "phone.attachmentLater": "En esta muestra no se pueden abrir los adjuntos",
  "phone.conversationGone": "Esta conversación ya no está acá",
  "phone.toAll": "A todos",
  "phone.verbLater": (verb: string): string => `«${verb}» no está disponible en esta muestra`,
  "phone.close": "Cerrar",
  "phone.blockSender": (name: string): string => `Bloquear a ${name}`,

  "phone.sample": "Pantalla de muestra",
  "phone.composeSample": "Podés recorrerla, pero todavía no se envía ni se guarda nada.",
  "phone.composeFrom": "De",
  "phone.composeTo": "Para",
  "phone.composeSubject": "Asunto",
  "phone.composeBody": "Escribí tu mensaje",
  "phone.send": "Enviar",
  "phone.attach": "Adjuntar un archivo",
  "phone.searchHint": "Escribí un nombre, un asunto o una palabra.",
  "phone.searchSample": "Los filtros y las sugerencias llegan más adelante. La búsqueda ya funciona.",
  "phone.scheduledSample": "Esta muestra todavía no lista los correos programados.",
  "phone.notificationsSample": "Así se va a ver un aviso",
  "phone.notificationsSampleBody":
    "Solo quién escribe y el asunto, nunca el texto. Esta muestra no manda ninguno.",

  "phone.settings": "Ajustes",
  "phone.thisAccount": "Esta cuenta",
  "phone.thisPhone": "Este teléfono",
  "phone.switch": "Cambiar",
  "phone.set.notifications": "Avisos",
  "phone.set.signature": "Firma del celular",
  "phone.set.offline": "Correo sin conexión",
  "phone.set.offlineDays": (days: number): string => `${days} días`,
  "phone.set.images": "Mostrar imágenes",
  "phone.set.imagesAlways": "Siempre",
  "phone.set.devices": "Tus dispositivos",
  "phone.set.swipe": "Al deslizar",
  "phone.set.theme": "Tema",
  "phone.set.themeSystem": "Automático",
  "phone.set.threads": "Agrupar respuestas",
  "phone.set.later": "Estos ajustes muestran cómo va a ser la app. Todavía no se pueden cambiar.",
  "phone.set.onComputer": "Los filtros y la respuesta automática se cambian desde la computadora.",

  "phone.demo": "Modo demostración",
  "phone.demoBody":
    "El correo de esta app es inventado y vive en la memoria de este teléfono. Al cerrar la app, todo vuelve a su lugar.",
  "phone.demoOffline": "Simular que no hay conexión",
  "phone.demoEmpty": "Vaciar la bandeja",
  "phone.demoReset": "Reponer los correos inventados",

  "phone.about": "Acerca de",
  "phone.version": (version: string): string => `Versión ${version}`,
  "phone.about.sourceBody": "El de esta misma versión, abierto",
  "phone.about.license": "Licencia",
  "phone.about.licenseBody": "AGPL-3.0: podés usarla y compartirla",
  "phone.about.thirdParty": "Componentes de otros",
  "phone.about.thirdPartyBody": "Sus autores y licencias",
  "phone.about.privacyBody": "Nadie en el medio lee tu correo",
  "phone.about.privacyText":
    "Esta muestra no habla con ningún servidor: no pide direcciones, no guarda nada y no mide nada. La app que se conecte va a hablar solo con tu propio servidor de correo, y con un intermediario que pasa avisos cerrados sin poder abrirlos.",
  "phone.opensBrowser": "Se abre en el navegador",
};

export const mobileLocales: Readonly<Record<Locale, MobileStrings>> = { en, es };

/** Keys that are plain text. */
export type MobilePlainKey = {
  [K in keyof MobileStrings]: MobileStrings[K] extends string ? K : never;
}[keyof MobileStrings];

/** Keys whose value takes parameters. */
export type MobileFormatKey = Exclude<keyof MobileStrings, MobilePlainKey>;
