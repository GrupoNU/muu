package jmaphttp

// What the sign-in page says, in each language it speaks. The Spanish is the
// approved one (docs/specs/L2-device-sessions.md §5.5); a test keeps the
// languages complete.

const defaultSigninLanguage = "es"

// signinDone is the page after a sign-in whose redirect the browser would have
// blocked. It is not an outcome of the spec's list, only a page.
const signinDone = "done"

type signinText struct {
	Title, Greeting string
	// The sentence that says what is about to be opened, where and by whom:
	// Before device With, then AsMuu, or Unknown Claims and the name the app gives
	// itself; last, NotYou. Names go between Open and Close. No text may say that
	// an app IS Muu's: that cannot be known (oauth/names.go).
	Before, With, AsMuu, Unknown, Claims, NotYou string
	Open, Close                                  string
	// Caution goes with an app this server does not know.
	Caution                   string
	Address, Password, Submit string
	Help, HelpText, Support   string
	GoTo                      string
	Return, PoweredBy         string

	phone, device string
}

// thisDevice names a device that did not say its name.
func (t signinText) thisDevice(platform string) string {
	if platform == "ios" || platform == "android" {
		return t.phone
	}
	return t.device
}

var signinTexts = map[string]signinText{
	"es": { // #nosec G101 -- the texts of a page
		Title:     "Entrar",
		Greeting:  "Hola, qué bueno verte",
		Before:    "Vas a abrir tu correo en ",
		With:      ", con ",
		AsMuu:     "una app que se presenta como Muu",
		Unknown:   "una app que este correo no conoce",
		Claims:    ", que dice llamarse ",
		Open:      "«",
		Close:     "»",
		Caution:   "Entrá solo si la instalaste vos y confiás en ella: va a poder leer y enviar tu correo.",
		NotYou:    "Si no fuiste vos, cerrá esta página.",
		Address:   "Tu dirección",
		Password:  "Contraseña", // secret-guard:allow
		Submit:    "Entrar",
		Help:      "¿Necesitás ayuda?",
		HelpText:  "Si tu casilla usa verificación en dos pasos o entrás con la cuenta de tu organización, usá una contraseña de aplicación con acceso a correo, envío y filtros.",
		Support:   "Pedir ayuda",
		GoTo:      "Ir a ",
		Return:    "Volver a la app",
		PoweredBy: "Con tecnología de Muu",
		phone:     "este teléfono",
		device:    "este dispositivo",
	},
	"en": {
		Title:     "Sign in",
		Greeting:  "Hello, good to see you",
		Before:    "You are about to open your mail on ",
		With:      ", with ",
		AsMuu:     "an app that introduces itself as Muu",
		Unknown:   "an app this mail service does not know",
		Claims:    ", which calls itself ",
		Open:      "“",
		Close:     "”",
		Caution:   "Sign in only if you installed it yourself and trust it: it will be able to read and send your mail.",
		NotYou:    "If this wasn't you, close this page.",
		Address:   "Your address",
		Password:  "Password",
		Submit:    "Sign in",
		Help:      "Need help?",
		HelpText:  "If your mailbox uses two-step verification, or you sign in with your organization's account, use an app password with access to mail, sending and filters.",
		Support:   "Ask for help",
		GoTo:      "Go to ",
		Return:    "Back to the app",
		PoweredBy: "Powered by Muu",
		phone:     "this phone",
		device:    "this device",
	},
}

// signinMessage is an outcome in words: what happened, and what to do.
type signinMessage struct{ What, Then string }

var signinMessages = map[string]map[string]signinMessage{
	"es": {
		signinInvalid:           {"Dirección o contraseña incorrectas.", "Revisá mayúsculas y probá otra vez."},
		signinRateLimited:       {"Hubo demasiados intentos.", "Esperá unos minutos y probá de nuevo."},
		signinBackend:           {"No pudimos comprobar tu contraseña.", "Probá de nuevo en unos minutos."},
		signinAppPasswordScope:  {"Esa contraseña de aplicación no alcanza.", "Creá una con acceso a correo, envío y filtros. Si es también la contraseña de tu casilla, cambiala por una que no uses como contraseña de aplicación."},
		signinUnverifiable:      {"No pudimos comprobar tu ingreso.", "Probá de nuevo en unos minutos."},
		signinSuspended:         {"Tu casilla está suspendida.", "Hablá con quien la administra."},
		signinDisabled:          {"Tu casilla está deshabilitada.", "Hablá con quien la administra."},
		signinDeleting:          {"Tu casilla se está borrando.", "Si te parece un error, hablá con quien la administra."},
		signinCredentialRevoked: {"Muu perdió el acceso a tu casilla.", "Quien la administra tiene que repararlo."},
		signinWrongHost:         {"Esta casilla ingresa por otra dirección.", "Volvé a la app y agregala otra vez."},
		signinTooManyDevices:    {"Llegaste al máximo de dispositivos.", "Cerrá alguno desde la web."},
		signinExpired:           {"Esta página venció.", "Volvé a la app y empezá de nuevo."},
		signinClientInvalid:     {"No pudimos abrir el ingreso.", "Volvé a la app y probá de nuevo."},
		signinDone:              {"Listo.", "Ya podés volver a la app."},
	},
	"en": {
		signinInvalid:           {"Wrong address or password.", "Check the capitals and try again."},
		signinRateLimited:       {"There were too many attempts.", "Wait a few minutes and try again."},
		signinBackend:           {"We could not check your password.", "Try again in a few minutes."},
		signinAppPasswordScope:  {"That app password is not enough.", "Create one with access to mail, sending and filters. If it is also your mailbox password, change it for one you do not use as an app password."},
		signinUnverifiable:      {"We could not verify your sign-in.", "Try again in a few minutes."},
		signinSuspended:         {"Your mailbox is suspended.", "Talk to whoever manages it."},
		signinDisabled:          {"Your mailbox is disabled.", "Talk to whoever manages it."},
		signinDeleting:          {"Your mailbox is being deleted.", "If you think this is a mistake, talk to whoever manages it."},
		signinCredentialRevoked: {"Muu lost access to your mailbox.", "Whoever manages it has to repair it."},
		signinWrongHost:         {"This mailbox signs in at another address.", "Go back to the app and add it again."},
		signinTooManyDevices:    {"You have reached the maximum number of devices.", "Close one of them on the web."},
		signinExpired:           {"This page has expired.", "Go back to the app and start again."},
		signinClientInvalid:     {"We could not open the sign-in.", "Go back to the app and try again."},
		signinDone:              {"Done.", "You can go back to the app now."},
	},
}
