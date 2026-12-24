package jmaphttp

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"html/template"
	"math"
	"mime"
	"net/http"
	"net/url"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/store"
)

// The sign-in page for native apps (docs/specs/L2-device-sessions.md §5.5).
//
// People type their mailbox password here, so the page is as little as it can
// be: HTML rendered by muud, one stylesheet, the brand's logo. No script, and a
// policy under which none could run. The decision about the password is in
// signin.go; what the texts say is in signin_text.go.
//
// # Going back to the app
//
// Only one thing redirects by itself: a code, after a password was accepted.
// Every error is told to the person, with a button that takes the error back to
// the app. RFC 9700 §4.11.2 asks for this: anyone can register a client and any
// link can lead here, so a redirect without a person signing in would let a
// stranger open any app on the phone, with any address, through a link that
// shows the mail server's name.
//
// # The Referer
//
// The policy is strict-origin and not no-referrer: with no-referrer a browser
// sends `Origin: null` on a form's POST (Fetch §3.2, "append a request Origin
// header"), and Origin is how a submission is known to come from this page.
// strict-origin gives nobody more than the host name.

//go:embed signinpage/page.html signinpage/page.css
var signinPageFiles embed.FS

var (
	signinTemplate = template.Must(template.ParseFS(signinPageFiles, "signinpage/page.html"))
	signinCSS      = mustReadSigninFile("signinpage/page.css")
)

func mustReadSigninFile(name string) []byte {
	b, err := signinPageFiles.ReadFile(name)
	if err != nil {
		panic(err)
	}
	return b
}

// maxSigninBody bounds the form: a transaction, an address and a password.
const maxSigninBody = 16 * 1024

// signinPage is what the template shows.
type signinPage struct {
	Lang  string
	Text  signinText
	Brand signinBrand

	// Code is the outcome being told, "" on a first visit; Message is it in
	// words, and Status and RetryAfter go with it.
	Code       string
	Message    signinMessage
	RetryAfter time.Duration

	// Form shows the form; without it the page is only the message.
	Form    bool
	Txn     string
	Address string
	// Expected is an app with the scheme of Muu's, which says that it is Muu and
	// may not be; any other goes by App, with a warning.
	Expected bool
	App      string
	Device   string
	// Named says Device is a name the app gave, and not our words for it.
	Named bool

	// Return is where the button back to the app leads.
	Return template.URL
	// Owner is the host the mailbox signs in at, for wrong_host.
	Owner string

	formAction string
}

// handleAuthorizePage serves GET /oauth/authorize.
func (s *Server) handleAuthorizePage(w http.ResponseWriter, r *http.Request, issuer string) {
	page := s.newSigninPage(r)
	if ok, wait := s.oauth.pages.take(clientNetwork(r)); !ok {
		s.oauth.count(OAuthResultRateLimited)
		page.RetryAfter = wait
		s.writeSigninPage(w, page.tell(signinRateLimited))
		return
	}
	req, err := oauth.ParseRequest(r.URL.RawQuery, oauth.Resource(issuer), s.oauth.clients)
	if err != nil {
		s.oauth.count(OAuthResultClientInvalid)
		var refused *oauth.RequestError
		if errors.As(err, &refused) && refused.RedirectURI != "" {
			page.returnTo(oauth.ErrorRedirect(refused.RedirectURI, issuer, refused.Code, refused.State))
		}
		s.writeSigninPage(w, page.tell(signinClientInvalid))
		return
	}

	if oauth.NameTaken(req.ClientName, req.OwnScheme, page.Brand.Name, page.Brand.short) {
		// Registered before this brand had its name, or at another host.
		s.oauth.count(OAuthResultClientInvalid)
		s.writeSigninPage(w, page.tell(signinClientInvalid))
		return
	}

	txn, sealed, cookie, err := s.oauth.transactions.Begin(req, issuer, s.oauth.now())
	if err != nil {
		s.log.Error("oauth: a sign-in could not be started", "error", err)
		s.writeSigninPage(w, page.tell(signinBackend))
		return
	}
	forgetOldPages(w, r)
	http.SetCookie(w, transactionCookie(txn, cookie, int(oauth.TransactionTTL.Seconds())))
	page.showForm(txn, sealed, req.LoginHint)
	s.writeSigninPage(w, page)
}

// maxOpenPages is how many sign-in pages one browser may have open.
const maxOpenPages = 5

// forgetOldPages takes back the cookies of the oldest open pages, so that links
// to this page cannot fill a browser with them. Browsers send the oldest first
// (RFC 6265 §5.4).
func forgetOldPages(w http.ResponseWriter, r *http.Request) {
	var open []string
	for _, c := range r.Cookies() {
		if strings.HasPrefix(c.Name, oauth.CookiePrefix) {
			open = append(open, c.Name)
		}
	}
	for i := 0; i <= len(open)-maxOpenPages; i++ {
		http.SetCookie(w, expiredCookie(open[i]))
	}
}

func expiredCookie(name string) *http.Cookie {
	return &http.Cookie{Name: name, Path: "/", MaxAge: -1, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode}
}

// transactionCookie ties the page to this browser. Strict: nothing but the page
// itself has any business sending it.
func transactionCookie(t oauth.Transaction, value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name: t.CookieName(), Value: value, Path: "/", MaxAge: maxAge,
		Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode,
	}
}

// handleAuthorizeSubmit serves POST /oauth/authorize.
func (s *Server) handleAuthorizeSubmit(w http.ResponseWriter, r *http.Request, issuer string) {
	page := s.newSigninPage(r)

	// A panic below here could carry the password in its value, and the
	// server's recovery logs that value.
	defer func() {
		if p := recover(); p != nil {
			s.log.Error("oauth: panic while signing in", "type", fmt.Sprintf("%T", p), "stack", string(debug.Stack()))
			s.oauth.count(OAuthResultBackend)
			s.writeSigninPage(w, page.tell(signinBackend))
		}
	}()

	txn, form, ok := s.openSubmission(w, r, issuer)
	if !ok {
		s.oauth.count(OAuthResultClientInvalid)
		s.writeSigninPage(w, page.tell(signinExpired))
		return
	}
	back := func(code string) string {
		return oauth.ErrorRedirect(txn.Request.RedirectURI, issuer, code, txn.Request.State)
	}
	if txn.Expired(s.oauth.now()) {
		s.oauth.count(OAuthResultClientInvalid)
		page.returnTo(back(oauth.ErrAccessDenied))
		s.writeSigninPage(w, page.tell(signinExpired))
		return
	}

	host := resolveBrandingHost(r.Host)
	out := s.oauth.signin.try(r.Context(), signinAttempt{
		host: host, ip: clientNetwork(r), address: form.Get("username"), password: form.Get("password"),
		binding: s.branding.hostBinding(),
	})
	target := ""
	if out.code == signinOK {
		var err error
		if target, err = s.issueCode(r, txn, issuer, host, out); err != nil {
			s.log.Error("oauth: a code could not be stored", "account_id", out.account.ID, "error", err)
			out = signinOutcome{code: signinBackend}
		}
	}
	s.oauth.count(resultOf(out.code))

	if out.code != signinOK {
		page.RetryAfter, page.Owner = out.wait, out.owner
		if keepsForm(out.code) {
			page.showForm(txn, form.Get("txn"), form.Get("username"))
		} else {
			page.returnTo(back(oauth.ErrAccessDenied))
		}
		s.writeSigninPage(w, page.tell(out.code))
		return
	}

	// The page is spent: a copy of it cannot be submitted again.
	http.SetCookie(w, expiredCookie(txn.CookieName()))
	if oauth.FormActionSource(txn.Request.RedirectURI) == "" {
		// The browser would block this redirect (oauth.FormActionSource).
		page.returnTo(target)
		s.writeSigninPage(w, page.tell(signinDone))
		return
	}
	s.setSigninHeaders(w, txn.Request.RedirectURI)
	// 303 and no other: it is the one status that makes every browser drop the
	// body, which has the password (RFC 9700 §4.12).
	w.Header().Set("Location", target)
	w.WriteHeader(http.StatusSeeOther)
}

// openSubmission checks that a form was submitted from the page this server
// gave to this browser, before anything in it is acted on. Expiry is the
// caller's.
func (s *Server) openSubmission(w http.ResponseWriter, r *http.Request, issuer string) (oauth.Transaction, url.Values, bool) {
	none := oauth.Transaction{}
	if r.Header.Get("Origin") != issuer {
		return none, nil, false
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return none, nil, false
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
		return none, nil, false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxSigninBody)
	if err := r.ParseForm(); err != nil {
		return none, nil, false
	}
	// PostForm: nothing is ever taken from the query, where a password would
	// end up in logs.
	form := r.PostForm
	for _, name := range []string{"txn", "username", "password"} {
		if len(form[name]) != 1 {
			return none, nil, false
		}
	}
	txn, err := s.oauth.transactions.Open(form.Get("txn"))
	if err != nil || txn.Issuer != issuer {
		return none, nil, false
	}
	cookies := r.CookiesNamed(txn.CookieName())
	if len(cookies) != 1 || !txn.BoundTo(cookies[0].Value) {
		return none, nil, false
	}
	return txn, form, true
}

// issueCode stores an authorization code and returns where it goes.
func (s *Server) issueCode(r *http.Request, txn oauth.Transaction, issuer, host string, out signinOutcome) (string, error) {
	code, hash, err := oauth.NewCode()
	if err != nil {
		return "", err
	}
	now := s.oauth.now()
	q := txn.Request
	if err := s.oauth.store.CreateOAuthCode(r.Context(), store.OAuthCode{
		Hash: hash, AccountID: out.account.ID, Host: host,
		ClientHash: q.ClientHash, RedirectURI: q.RedirectURI, CodeChallenge: q.CodeChallenge, DPoPJKT: q.DPoPThumbprint,
		Scopes: grantedScopes(q.Scopes, out.authn), Authn: out.authn,
		AppPasswordID: out.appPasswordID, PasswordMarker: out.marker,
		DeviceName: q.DeviceName, DevicePlatform: q.DevicePlatform,
		CreatedAt: now, ExpiresAt: now.Add(oauth.CodeTTL),
	}); err != nil {
		return "", err
	}
	s.log.Info("oauth: an app signed in", "account_id", out.account.ID, "host", host, "authn", out.authn)
	return oauth.CodeRedirect(q.RedirectURI, issuer, code, q.State), nil
}

func (o *oauthAPI) count(result string) {
	if o.recorder != nil {
		o.recorder.IncOAuthAuthorize(result)
	}
}

// resultOf is the metric label of an outcome.
func resultOf(code string) string {
	switch code {
	case signinOK:
		return OAuthResultOK
	case signinInvalid:
		return OAuthResultInvalidCredentials
	case signinRateLimited:
		return OAuthResultRateLimited
	case signinBackend:
		return OAuthResultBackend
	case signinAppPasswordScope:
		return OAuthResultAppPassword
	case signinUnverifiable:
		return OAuthResultUnverifiable
	case signinExpired, signinClientInvalid:
		return OAuthResultClientInvalid
	}
	return OAuthResultAccount
}

// keepsForm reports whether trying again on the same page can help.
func keepsForm(code string) bool {
	switch code {
	case signinInvalid, signinRateLimited, signinBackend, signinAppPasswordScope, signinUnverifiable:
		return true
	}
	return false
}

// signinStatus is the HTTP status of an outcome. Password managers read a
// refusal from it.
func signinStatus(code string) int {
	switch code {
	case signinOK, signinDone:
		return http.StatusOK
	case signinRateLimited:
		return http.StatusTooManyRequests
	case signinBackend, signinUnverifiable:
		return http.StatusServiceUnavailable
	case signinExpired, signinClientInvalid:
		return http.StatusBadRequest
	}
	return http.StatusForbidden
}

func (s *Server) newSigninPage(r *http.Request) *signinPage {
	lang := signinLanguage(r.Header.Get("Accept-Language"))
	return &signinPage{
		Lang: lang, Text: signinTexts[lang],
		Brand: s.oauth.brands.of(resolveBrandingHost(r.Host), s.branding),
	}
}

// introducesItselfAsMuu is an app that answers at the address of Muu's own and calls
// itself so. Any app on a phone can do both, so it is never said that it IS Muu's.
func introducesItselfAsMuu(ownScheme bool, name string) bool {
	return ownScheme && oauth.Confusable(name, oauth.OwnName)
}

func (p *signinPage) showForm(txn oauth.Transaction, sealed, address string) {
	p.Form, p.Txn, p.formAction = true, sealed, txn.Request.RedirectURI
	p.Address = oauth.CleanText(address, oauth.MaxAddressLen)
	p.App, p.Device = txn.Request.ClientName, txn.Request.DeviceName
	p.Expected = introducesItselfAsMuu(txn.Request.OwnScheme, p.App)
	if p.Named = p.Device != ""; !p.Named {
		p.Device = p.Text.thisDevice(txn.Request.DevicePlatform)
	}
}

// returnTo sets the button. template.URL turns off the template's own check of
// the scheme, which knows only the web's; the URI was held to a stricter one
// when it was registered.
func (p *signinPage) returnTo(uri string) { p.Return = template.URL(uri) } // #nosec G203 -- see above

func (p *signinPage) tell(code string) *signinPage {
	p.Code, p.Message = code, signinMessages[p.Lang][code]
	return p
}

// setSigninHeaders sets what every answer of the page carries.
func (s *Server) setSigninHeaders(w http.ResponseWriter, redirectURI string) {
	action := "'none'"
	if redirectURI != "" {
		// Chromium and WebKit hold the redirect that follows a form to
		// form-action too, so the app's scheme has to be in it.
		action = strings.TrimSpace("'self' " + oauth.FormActionSource(redirectURI))
	}
	h := w.Header()
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; "+
		"form-action "+action+"; frame-ancestors 'none'; base-uri 'none'")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "strict-origin")
	h.Set("X-Frame-Options", "DENY")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
}

func (s *Server) writeSigninPage(w http.ResponseWriter, p *signinPage) {
	var body bytes.Buffer
	if err := signinTemplate.ExecuteTemplate(&body, "page.html", p); err != nil {
		s.log.Error("oauth: the sign-in page could not be rendered", "error", err)
		writeGenericProblem(w, http.StatusInternalServerError, "internal server error")
		return
	}
	s.setSigninHeaders(w, p.formAction)
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Language", p.Lang)
	h.Add("Vary", "Accept-Language")
	if p.RetryAfter > 0 {
		h.Set("Retry-After", retryAfter(p.RetryAfter))
	}
	w.WriteHeader(signinStatus(p.Code))
	_, _ = w.Write(body.Bytes())
}

// handleSigninStylesheet serves the page's stylesheet in the host's colors. Its
// URL carries a version, so a new brand does not wait for a cache.
func (s *Server) handleSigninStylesheet(w http.ResponseWriter, r *http.Request, _ string) {
	brand := s.oauth.brands.of(resolveBrandingHost(r.Host), s.branding)
	h := w.Header()
	h.Set("Content-Type", "text/css; charset=utf-8")
	h.Set("Cache-Control", fmt.Sprintf("public, max-age=%d", BrandingMaxAge))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	_, _ = w.Write(brand.css)
}

// signinLanguage picks between the page's languages by the browser's
// preference (RFC 9110 §12.5.4), with the web app's own default.
func signinLanguage(header string) string {
	best, bestQ := defaultSigninLanguage, 0.0
	for _, item := range strings.Split(header, ",") {
		tag, params, _ := strings.Cut(item, ";")
		primary, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(tag)), "-")
		if _, ok := signinTexts[primary]; !ok {
			continue
		}
		q := 1.0
		if v, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			var err error
			if q, err = strconv.ParseFloat(v, 64); err != nil || math.IsNaN(q) {
				continue
			}
		}
		if q > bestQ {
			best, bestQ = primary, q
		}
	}
	return best
}

// signinCSSVersion names a stylesheet by its content.
func signinCSSVersion(css []byte) string {
	sum := sha256.Sum256(css)
	return hex.EncodeToString(sum[:6])
}

// normalizeSupport drops a support link this page cannot offer.
func normalizeSupport(u string) string {
	if !branding.SafeURL(u) {
		return ""
	}
	return u
}
