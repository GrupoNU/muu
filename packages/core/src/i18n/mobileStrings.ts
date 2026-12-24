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
  "phone.addressPlaceholder": "name@yourcompany.com",
  "phone.continue": "Continue",
  "phone.accountSource": "Invented account, for the demonstration",

  // --- adding an account ---
  "phone.addBody": "Write your email address.",
  "phone.addressLabel": "Your email address",
  "phone.addressInvalid": "Check the address. It looks like name@yourcompany.com",
  "phone.looking": "Looking for your mail",
  "phone.opening": "Opening the page",
  "phone.openAgain": "Open it again",
  "phone.openAgainNote": "If the page did not come up, open it again.",
  "phone.notIn": "You did not sign in",
  "phone.notInBody": "The page was closed before you finished. You can open it again.",
  "phone.seeDemo": "See the demonstration",
  "phone.noInternet": "No internet right now",
  "phone.noInternetBody": "Your address stays written. You go on from here as soon as it is back.",
  "phone.tryAgain": "Try again",
  "phone.otherAddress": "Use another address",
  "phone.foundTitle": "We found your mail",
  "phone.foundBody": (domain: string): string =>
    `You will sign in on the page of ${domain}. You write your password there: the app does not see it.`,
  "phone.foundBody2": "Write your password on that page. You come back here by yourself.",
  "phone.pageAt": "The page is at",
  "phone.openPage": "Open the page",
  "phone.notMine": "If you do not recognize this address, do not go on.",
  "phone.confirmTitle": "Is this where your mail is?",
  "phone.confirmDelegated": (domain: string): string =>
    `${domain} says its mail is with somebody else. That is usual when a provider runs it. Go on only if you recognize the address below.`,
  "phone.confirmUnverifiedTitle": "We could not check this page",
  "phone.confirmUnverified": (domain: string): string =>
    `Nobody could prove that this page belongs to ${domain}. Do not write your password there unless whoever runs your mail gave you this address.`,
  "phone.confirmGuessed": (domain: string): string =>
    `We tried an address of ${domain} and there is mail there, but nobody told us that it is yours.`,
  "phone.confirmYes": "Yes, open the page",
  "phone.confirmNo": "No, use another address",
  "phone.noneTitle": (app: string): string => `Your company can join ${app}`,
  "phone.noneBody": (domain: string, app: string): string =>
    `The mail of ${domain} is not on ${app} yet. The person who runs it can turn it on.`,
  "phone.noneBody2":
    "We wrote the message for you: send it, and when it is ready you sign in with this same address.",
  "phone.sendMessage": "Send the message",
  "phone.inviteSubject": (app: string): string => `Could we add our email to ${app}?`,
  "phone.inviteBody": (domain: string, app: string, source: string): string =>
    `Hi! I'd like to use ${app} to read my ${domain} email on my phone. It's an open source mail app for mailcow servers, and it runs on our own server.\n\nCould you take a look? Here is how to install it: ${source}\n\nOnce it's ready, I'll sign in with my usual address. Thank you!`,
  "phone.notServedTitle": "Your mail is not here yet",
  "phone.notServedBody": (host: string, domain: string): string =>
    `${host} works, but it does not have the mail of ${domain}. The person who runs it can add it.`,
  "phone.silentTitle": "Your company's mail is not answering",
  "phone.silentBody": (host: string): string =>
    `${host} does not answer right now. It is not your address. Try again in a while.`,
  "phone.insecureTitle": "We stopped to protect your password",
  "phone.insecureBody": (domain: string): string =>
    `We could not check that this page really belongs to ${domain}. We sent nothing.`,
  "phone.insecureBody2": "The person who runs the mail can fix it. The detail is ready to send.",
  "phone.forAdmin": "For whoever runs it",
  "phone.insecureDetail": "The certificate of this server is not valid",
  "phone.sendDetail": "Send the detail",

  // --- when signing in did not work ---
  "phone.problem.lostTitle": "The connection was cut",
  "phone.problem.lostBody": "The connection dropped just as you were signing in. Please do it once more.",
  "phone.problem.busyTitle": "The server is busy",
  "phone.problem.busyBody": "It could not finish now. Nothing is wrong with your password. Try again in a while.",
  "phone.problem.clockTitle": "Check the date and time",
  "phone.problem.clockBody":
    "This phone's clock is wrong, and the server cannot trust it. Put it on automatic in the system's settings and try again.",
  "phone.problem.againTitle": "Let us start again",
  "phone.problem.againBody": "The sign-in expired before it finished. Your password was not kept anywhere.",
  "phone.problem.devicesTitle": "Too many devices",
  "phone.problem.devicesBody":
    "Your mailbox is open on as many devices as it can be. Ask whoever runs your mail to close one you do not use.",
  "phone.problem.elsewhereTitle": "Your mail opens at another address",
  "phone.problem.elsewhereBody": "Ask whoever runs your mail which one is yours.",
  "phone.problem.appTitle": "This server does not take this app",
  "phone.problem.appBody": "It is not about you. Tell whoever runs your mail, with the code below.",
  "phone.problem.browserTitle": "You need a browser",
  "phone.problem.browserBody": "The page of your company opens in the phone's browser, and there is none turned on.",
  "phone.problem.unknownTitle": "We could not sign you in",
  "phone.problem.unknownBody": "Try again. If it goes on, tell whoever runs your mail, with the code below.",
  "phone.code": (code: string): string => `Code: ${code}`,

  // --- an account that cannot be used now ---
  "phone.closedTitle": "You are signed out on this phone",
  "phone.closed.user_revoked": "You signed it out from another device.",
  "phone.closed.admin_revoked": "The person who runs your mail signed it out.",
  "phone.closed.password_changed": "Your password changed. Sign in with the new one.",
  "phone.closed.expired":
    "It was a while without use. Sign in again and you go on where you were.",
  "phone.closed.security": "We signed it out for safety. Sign in again.",
  "phone.closed.account_deleted":
    "This mailbox does not exist any more. If that looks wrong, talk to whoever runs it.",
  "phone.closed.other": "Your session ended. Sign in again.",
  "phone.closedErased": (name: string): string =>
    `The mail of ${name} is not on this phone any more. In your account everything is still there.`,
  "phone.closedNotYou": "Was it not you? Tell whoever runs your mail.",
  "phone.againTitle": "Sign in again",
  "phone.signInAgain": "Sign in again",
  "phone.goingTo": (host: string): string => `At ${host}`,
  "phone.goToAccount": (name: string): string => `Go to ${name}`,
  "phone.suspendedTitle": "Your mailbox is suspended",
  "phone.suspendedBody": (name: string): string =>
    `The person who runs the mail of ${name} suspended it. Your mail is still there.`,
  "phone.suspendedBody2": "When it is back, you get in as always: you do not have to do anything else.",
  "phone.askToReactivate": "Ask them to turn it on",
  "phone.blockedTitle": "Your mailbox cannot be used now",
  "phone.blockedBody": "Nothing was erased. Talk to whoever runs your mail.",
  "phone.accountSilentTitle": (name: string): string => `The mail of ${name} is not answering`,
  "phone.accountSilentBody": "We keep trying by ourselves. Your mail is safe on the server.",
  "phone.accountNeedsYou": (name: string): string => `${name}: open it to see what happened`,
  "phone.offlineLive": "You see what had already arrived. New mail comes in when the connection is back.",
  "phone.notUpdated": "Could not update",
  "phone.notUpdatedBody": "You see what had already arrived. Pull down to try again.",
  "phone.readOnly": "This mailbox is read-only",
  "phone.readOnlyBody": "You can read, search and tidy your mail.",
  "phone.storageFailed": "We could not read your accounts",
  "phone.storageFailedBody": "The phone did not give them to us. Nothing was erased. Restart the phone and open the app again.",

  // --- taking an account off this phone ---
  "phone.remove": "Remove",
  "phone.removeNamed": (address: string): string => `Remove ${address} from this phone`,
  "phone.removeTitle": "Remove this account?",
  "phone.removeBody": (addresses: string): string =>
    `${addresses} goes away from this phone. In your account everything stays.`,
  "phone.removing": "Erasing",
  "phone.cancel": "Cancel",
  "phone.removed": (address: string): string => `Nothing of ${address} is left on this phone.`,
  "phone.removeFailed": "We could not erase everything. Try again.",

  // --- the reader ---
  "phone.back": "Back",
  "phone.previousMessages": (count: number): string => 
    count === 1 ? "earlier message" : "earlier messages",
  "phone.expandMessage": "Shows the whole message",
  "phone.collapseMessage": "Shows only the first line",
  "phone.asText": "This is the text of the message: its design could not be shown safely on this phone.",
  "phone.cutShort": "This message is very long, and only its beginning is shown here. On the computer you can download it whole.",
  "phone.oldWebView":
    "This is the text of the message. To see its design, update “Android System WebView” in the app store: the one on this phone is too old to show images safely.",
  "phone.linkElsewhere": "This link goes somewhere else",
  "phone.linkElsewhereBody": (shown: string, real: string): string => `Its text says ${shown}, and it opens ${real}.`,
  "phone.linkUnknownBody": (real: string): string => `It opens ${real}.`,
  "phone.linkOpen": (real: string): string => `Open ${real}`,
  "phone.imagesWaiting": (count: number): string => (count === 1 ? "1 image waiting" : `${count} images waiting`),
  "phone.showImages": "Show",
  "phone.imagesFailed": "The images could not be loaded.",
  "phone.unverified": "We could not check who sent this",
  "phone.unverifiedBody": "If it asks you for information or money, confirm it some other way first.",
  "phone.unverifiedSender": "Sender not checked",
  "phone.seeDetails": "See details",
  "phone.linkInSpam": "Links do not open while the message is in Spam",
  "phone.noAppForLink": "No app on this phone opens that link",
  "phone.shareFile": (name: string): string => `Share ${name}`,
  "phone.openFileHint": "Downloads it and opens it",
  "phone.cancelDownload": "Cancels the download",
  "phone.downloading": (done: string, total: string): string => `${done} of ${total}`,
  "phone.fileFailed": (name: string): string => `“${name}” could not be downloaded`,
  "phone.fileNoApp": (name: string): string => `No app on this phone opens “${name}”. You can share it`,
  "phone.fileBlocked": (kind: string): string => `For your safety, .${kind} files are not opened here`,
  "phone.fileOnlyShared": (name: string): string =>
    `“${name}” can hold a program or a fake page, and is not opened here. If you know who sent it, you can share it to another app`,
  "phone.shareFileHint": "It is not opened here. It can be shared",
  "phone.fileNotHere": "Attachments cannot be opened on this phone yet",
  "phone.conversationGone": "This conversation is no longer here",
  "phone.toAll": "Reply all",
  "phone.verbLater": (verb: string): string => `“${verb}” is not available yet`,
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
  "phone.scheduledSample": "The app does not list scheduled messages yet.",
  "phone.notificationsSample": "This is how a notification will look",
  "phone.notificationsSampleBody":
    "Only the sender and the subject, never the text. The app does not send any yet.",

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
  "phone.set.imagesAsk": "Ask first",
  "phone.set.imagesBody": "Images come through your company's server, so that senders do not learn when or where you read them. In Spam they never load, and they wait for a tap when the sender's domain does not confirm the message.",
  "phone.set.failed": "The change could not be saved",
  "phone.set.devices": "Your devices",
  "phone.set.swipe": "When you swipe",
  "phone.set.theme": "Theme",
  "phone.set.themeSystem": "Automatic",
  "phone.set.threads": "Group replies",
  "phone.set.later": "These settings show how the app will be. For now, only “Show images” can be changed.",
  "phone.set.onComputer": "Filters and the automatic reply are changed on the computer.",

  // --- the demonstration ---
  "phone.demo": "Demonstration mode",
  "phone.demoBody":
    "This mail is invented and lives in this phone's memory. Closing the app puts everything back.",
  "phone.demoOffline": "Pretend there is no connection",
  "phone.demoEmpty": "Empty the inbox",
  "phone.demoReset": "Put the invented mail back",
  "phone.demoLeave": "Leave the demonstration",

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
    "The app talks only to the server of your mail, and measures nothing. To find it, it asks for your company's domain, never for your address. Your password is written on your company's page and the app does not see it. This phone keeps the key of your session in its security chip, and no mail once you close the app.",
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
  "phone.addressPlaceholder": "nombre@tuempresa.com",
  "phone.continue": "Continuar",
  "phone.accountSource": "Cuenta inventada, para la demostración",

  "phone.addBody": "Escribí tu dirección de correo.",
  "phone.addressLabel": "Tu dirección de correo",
  "phone.addressInvalid": "Revisá la dirección. Es como nombre@tuempresa.com",
  "phone.looking": "Buscando tu correo",
  "phone.opening": "Abriendo la página",
  "phone.openAgain": "Abrirla otra vez",
  "phone.openAgainNote": "Si la página no apareció, abrila otra vez.",
  "phone.notIn": "No llegaste a entrar",
  "phone.notInBody": "La página se cerró antes de terminar. Podés abrirla de nuevo.",
  "phone.seeDemo": "Ver la demostración",
  "phone.noInternet": "Ahora no hay internet",
  "phone.noInternetBody": "Tu dirección queda escrita. Seguís desde acá apenas vuelva.",
  "phone.tryAgain": "Probar de nuevo",
  "phone.otherAddress": "Usar otra dirección",
  "phone.foundTitle": "Encontramos tu correo",
  "phone.foundBody": (domain: string): string =>
    `Vas a entrar en la página de ${domain}. Ahí escribís tu contraseña: la app no la ve.`,
  "phone.foundBody2": "Escribí tu contraseña en esa página. Después volvés acá solo.",
  "phone.pageAt": "La página está en",
  "phone.openPage": "Abrir la página",
  "phone.notMine": "Si no reconocés esta dirección, no sigas.",
  "phone.confirmTitle": "¿Tu correo está acá?",
  "phone.confirmDelegated": (domain: string): string =>
    `${domain} dice que su correo lo tiene otro. Es lo normal cuando lo maneja un proveedor. Seguí solo si reconocés la dirección de abajo.`,
  "phone.confirmUnverifiedTitle": "No pudimos comprobar esta página",
  "phone.confirmUnverified": (domain: string): string =>
    `Nadie pudo probar que esta página sea de ${domain}. No escribas ahí tu contraseña, salvo que esta dirección te la haya dado quien administra tu correo.`,
  "phone.confirmGuessed": (domain: string): string =>
    `Probamos una dirección de ${domain} y ahí hay correo, pero nadie nos dijo que sea el tuyo.`,
  "phone.confirmYes": "Sí, abrir la página",
  "phone.confirmNo": "No, usar otra dirección",
  "phone.noneTitle": (app: string): string => `Tu empresa puede sumarse a ${app}`,
  "phone.noneBody": (domain: string, app: string): string =>
    `El correo de ${domain} todavía no está en ${app}. Lo activa la persona que lo administra.`,
  "phone.noneBody2":
    "Te dejamos el mensaje escrito: se lo mandás y, cuando esté, entrás con esta misma dirección.",
  "phone.sendMessage": "Mandarle el mensaje",
  "phone.inviteSubject": (app: string): string => `¿Sumamos nuestro correo a ${app}?`,
  "phone.inviteBody": (domain: string, app: string, source: string): string =>
    `¡Hola! Quiero usar ${app} para leer el correo de ${domain} en el celular. Es una app de correo de código abierto para servidores mailcow, y se instala en nuestro propio servidor.\n\n¿Lo podés ver? Acá está cómo instalarla: ${source}\n\nCuando esté lista, entro con mi dirección de siempre. ¡Gracias!`,
  "phone.notServedTitle": "Tu correo todavía no está acá",
  "phone.notServedBody": (host: string, domain: string): string =>
    `${host} funciona, pero no tiene el correo de ${domain}. Lo puede sumar la persona que lo administra.`,
  "phone.silentTitle": "El correo de tu empresa no contesta",
  "phone.silentBody": (host: string): string =>
    `${host} no responde ahora. No es por tu dirección. Probá de nuevo en un rato.`,
  "phone.insecureTitle": "Frenamos para cuidar tu contraseña",
  "phone.insecureBody": (domain: string): string =>
    `No pudimos comprobar que esta página sea de verdad la de ${domain}. No mandamos nada.`,
  "phone.insecureBody2":
    "Lo resuelve la persona que administra el correo. Te dejamos el detalle listo.",
  "phone.forAdmin": "Para quien administra",
  "phone.insecureDetail": "El certificado de este servidor no es válido",
  "phone.sendDetail": "Mandarle el detalle",

  "phone.problem.lostTitle": "Se cortó la conexión",
  "phone.problem.lostBody": "La conexión se cortó justo cuando estabas entrando. Hacelo una vez más, por favor.",
  "phone.problem.busyTitle": "El servidor está ocupado",
  "phone.problem.busyBody": "No pudo terminar ahora. Tu contraseña no tiene nada malo. Probá de nuevo en un rato.",
  "phone.problem.clockTitle": "Revisá la fecha y la hora",
  "phone.problem.clockBody":
    "El reloj de este teléfono está mal y el servidor no puede confiar en él. Ponelo en automático en los ajustes del sistema y probá de nuevo.",
  "phone.problem.againTitle": "Empecemos de nuevo",
  "phone.problem.againBody": "El ingreso venció antes de terminar. Tu contraseña no quedó guardada en ningún lado.",
  "phone.problem.devicesTitle": "Hay demasiados dispositivos",
  "phone.problem.devicesBody":
    "Tu casilla ya está abierta en todos los dispositivos que puede. Pedile a quien administra tu correo que cierre uno que no uses.",
  "phone.problem.elsewhereTitle": "Tu correo se abre en otra dirección",
  "phone.problem.elsewhereBody": "Preguntale a quien administra tu correo cuál es la tuya.",
  "phone.problem.appTitle": "Este servidor no acepta esta app",
  "phone.problem.appBody": "No es por vos. Avisale a quien administra tu correo, con el código de abajo.",
  "phone.problem.browserTitle": "Hace falta un navegador",
  "phone.problem.browserBody":
    "La página de tu empresa se abre en el navegador del teléfono, y no hay ninguno activado.",
  "phone.problem.unknownTitle": "No pudimos entrar",
  "phone.problem.unknownBody": "Probá de nuevo. Si sigue, avisale a quien administra tu correo, con el código de abajo.",
  "phone.code": (code: string): string => `Código: ${code}`,

  "phone.closedTitle": "Se cerró tu sesión en este teléfono",
  "phone.closed.user_revoked": "La cerraste desde otro dispositivo.",
  "phone.closed.admin_revoked": "La cerró la persona que administra tu correo.",
  "phone.closed.password_changed": "Cambió tu contraseña. Entrá con la nueva.",
  "phone.closed.expired": "Pasó un tiempo sin uso. Entrá de nuevo y seguís donde estabas.",
  "phone.closed.security": "La cerramos por seguridad. Entrá de nuevo.",
  "phone.closed.account_deleted":
    "Esta casilla ya no existe. Si te parece un error, hablá con quien la administra.",
  "phone.closed.other": "Se cerró tu sesión. Entrá de nuevo.",
  "phone.closedErased": (name: string): string =>
    `El correo de ${name} ya no está en este teléfono. En tu cuenta queda todo.`,
  "phone.closedNotYou": "¿No fuiste vos? Avisale a quien administra tu correo.",
  "phone.againTitle": "Entrá de nuevo",
  "phone.signInAgain": "Volver a entrar",
  "phone.goingTo": (host: string): string => `En ${host}`,
  "phone.goToAccount": (name: string): string => `Ir a ${name}`,
  "phone.suspendedTitle": "Tu casilla está suspendida",
  "phone.suspendedBody": (name: string): string =>
    `La suspendió la persona que administra el correo de ${name}. Tu correo sigue guardado.`,
  "phone.suspendedBody2": "Cuando la reactive, entrás como siempre: no tenés que hacer nada más.",
  "phone.askToReactivate": "Pedir que la reactiven",
  "phone.blockedTitle": "Tu casilla no se puede usar ahora",
  "phone.blockedBody": "No se borró nada. Hablá con quien administra tu correo.",
  "phone.accountSilentTitle": (name: string): string => `El correo de ${name} no contesta`,
  "phone.accountSilentBody": "Seguimos probando solos. Tu correo está a salvo en el servidor.",
  "phone.accountNeedsYou": (name: string): string => `${name}: abrila para ver qué pasó`,
  "phone.offlineLive": "Ves lo que ya había llegado. Lo nuevo entra cuando vuelva la conexión.",
  "phone.notUpdated": "No se pudo actualizar",
  "phone.notUpdatedBody": "Ves lo que ya había llegado. Deslizá hacia abajo para probar de nuevo.",
  "phone.readOnly": "Esta casilla es solo para leer",
  "phone.readOnlyBody": "Podés leer, buscar y ordenar tu correo.",
  "phone.storageFailed": "No pudimos leer tus cuentas",
  "phone.storageFailedBody":
    "El teléfono no nos las dio. No se borró nada. Reiniciá el teléfono y abrí la app de nuevo.",

  "phone.remove": "Quitar",
  "phone.removeNamed": (address: string): string => `Quitar ${address} de este teléfono`,
  "phone.removeTitle": "¿Quitamos esta cuenta?",
  "phone.removeBody": (addresses: string): string =>
    `${addresses} se va de este teléfono. En tu cuenta queda todo.`,
  "phone.removing": "Borrando",
  "phone.cancel": "Cancelar",
  "phone.removed": (address: string): string => `No queda nada de ${address} en este teléfono.`,
  "phone.removeFailed": "No pudimos borrar todo. Probá de nuevo.",

  "phone.back": "Volver",
  "phone.previousMessages": (count: number): string => (count === 1 ? "anterior" : "anteriores"),
  "phone.expandMessage": "Muestra el mensaje completo",
  "phone.collapseMessage": "Muestra solo el primer renglón",
  "phone.asText": "Este es el texto del correo: su diseño no se pudo mostrar de forma segura en este teléfono.",
  "phone.cutShort": "Este correo es muy largo y acá se ve solo el comienzo. En la computadora lo podés descargar entero.",
  "phone.oldWebView":
    "Este es el texto del correo. Para ver su diseño, actualizá «Android System WebView» en la tienda de apps: la de este teléfono es muy vieja para mostrar imágenes de forma segura.",
  "phone.linkElsewhere": "Este enlace va a otro lado",
  "phone.linkElsewhereBody": (shown: string, real: string): string => `El texto dice ${shown}, y abre ${real}.`,
  "phone.linkUnknownBody": (real: string): string => `Abre ${real}.`,
  "phone.linkOpen": (real: string): string => `Abrir ${real}`,
  "phone.imagesWaiting": (count: number): string => (count === 1 ? "1 imagen en espera" : `${count} imágenes en espera`),
  "phone.showImages": "Mostrar",
  "phone.imagesFailed": "No se pudieron cargar las imágenes.",
  "phone.unverified": "No pudimos comprobar quién lo manda",
  "phone.unverifiedBody": "Si te pide datos o plata, confirmalo antes por otro medio.",
  "phone.unverifiedSender": "Remitente sin comprobar",
  "phone.seeDetails": "Ver detalles",
  "phone.linkInSpam": "Los enlaces no se abren mientras el correo esté en Spam",
  "phone.noAppForLink": "Ninguna app de este teléfono abre ese enlace",
  "phone.shareFile": (name: string): string => `Compartir ${name}`,
  "phone.openFileHint": "Lo descarga y lo abre",
  "phone.cancelDownload": "Cancela la descarga",
  "phone.downloading": (done: string, total: string): string => `${done} de ${total}`,
  "phone.fileFailed": (name: string): string => `No se pudo descargar «${name}»`,
  "phone.fileNoApp": (name: string): string => `Ninguna app de este teléfono abre «${name}». Lo podés compartir`,
  "phone.fileBlocked": (kind: string): string => `Por seguridad, acá no se abren archivos .${kind}`,
  "phone.fileOnlyShared": (name: string): string =>
    `«${name}» puede traer un programa o una página falsa, y acá no se abre. Si conocés a quien lo manda, lo podés compartir con otra app`,
  "phone.shareFileHint": "Acá no se abre. Se puede compartir",
  "phone.fileNotHere": "En este teléfono todavía no se pueden abrir los adjuntos",
  "phone.conversationGone": "Esta conversación ya no está acá",
  "phone.toAll": "A todos",
  "phone.verbLater": (verb: string): string => `«${verb}» todavía no está disponible`,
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
  "phone.scheduledSample": "La app todavía no lista los correos programados.",
  "phone.notificationsSample": "Así se va a ver un aviso",
  "phone.notificationsSampleBody":
    "Solo quién escribe y el asunto, nunca el texto. La app todavía no manda ninguno.",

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
  "phone.set.imagesAsk": "Preguntar antes",
  "phone.set.imagesBody": "Las imágenes llegan por el servidor de tu empresa, así quien escribe no se entera de cuándo ni dónde las leés. En Spam no se cargan nunca, y esperan un toque cuando el dominio de quien escribe no confirma el correo.",
  "phone.set.failed": "No se pudo guardar el cambio",
  "phone.set.devices": "Tus dispositivos",
  "phone.set.swipe": "Al deslizar",
  "phone.set.theme": "Tema",
  "phone.set.themeSystem": "Automático",
  "phone.set.threads": "Agrupar respuestas",
  "phone.set.later": "Estos ajustes muestran cómo va a ser la app. Por ahora solo se puede cambiar «Mostrar imágenes».",
  "phone.set.onComputer": "Los filtros y la respuesta automática se cambian desde la computadora.",

  "phone.demo": "Modo demostración",
  "phone.demoBody":
    "Este correo es inventado y vive en la memoria de este teléfono. Al cerrar la app, todo vuelve a su lugar.",
  "phone.demoOffline": "Simular que no hay conexión",
  "phone.demoEmpty": "Vaciar la bandeja",
  "phone.demoReset": "Reponer los correos inventados",
  "phone.demoLeave": "Salir de la demostración",

  "phone.about": "Acerca de",
  "phone.version": (version: string): string => `Versión ${version}`,
  "phone.about.sourceBody": "El de esta misma versión, abierto",
  "phone.about.license": "Licencia",
  "phone.about.licenseBody": "AGPL-3.0: podés usarla y compartirla",
  "phone.about.thirdParty": "Componentes de otros",
  "phone.about.thirdPartyBody": "Sus autores y licencias",
  "phone.about.privacyBody": "Nadie en el medio lee tu correo",
  "phone.about.privacyText":
    "La app habla solo con el servidor de tu correo y no mide nada. Para encontrarlo pregunta por el dominio de tu empresa, nunca por tu dirección. La contraseña se escribe en la página de tu empresa y la app no la ve. Este teléfono guarda la llave de tu sesión en su chip de seguridad, y ningún correo cuando cerrás la app.",
  "phone.opensBrowser": "Se abre en el navegador",
};

export const mobileLocales: Readonly<Record<Locale, MobileStrings>> = { en, es };

/** Keys that are plain text. */
export type MobilePlainKey = {
  [K in keyof MobileStrings]: MobileStrings[K] extends string ? K : never;
}[keyof MobileStrings];

/** Keys whose value takes parameters. */
export type MobileFormatKey = Exclude<keyof MobileStrings, MobilePlainKey>;
