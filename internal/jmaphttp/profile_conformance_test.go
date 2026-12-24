package jmaphttp

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

// Conformance of the sign-in for native apps, clause by clause
// (docs/specs/L2-device-sessions.md §11, S8), to the two documents that ask something
// of the server and that nobody else tests for us:
//
//	P   draft-ietf-mailmaint-oauth-public-08, the profile
//	D   RFC 9449, DPoP
//
// Every requirement of theirs on a server is here (MUST, and the SHOULDs that change
// what an app sees), with the tests that prove it, or why there is none. What they ask
// of a client is not: it is in docs/specs/app-sign-in-contract.md, and is the app's to
// prove. The other RFCs are covered by the acceptance criteria of S2 to S4.
//
// A clause is one of three things, and never silence:
//
//	proof      tests, which have to exist
//	notHere    the clause is about something this server does not have
//	deviation  this server does otherwise, on purpose; where that was decided
type clause struct {
	ref, asks string
	proof     []string
	notHere   string
	deviation string
}

var clauses = []clause{
	// --- Finding the server ---
	{ref: "P 2.1", asks: "protected resource metadata, with authorization_servers and one issuer", proof: []string{"TestOAuthMetadata"}},
	{ref: "P 2.1", asks: "a request without credentials names the metadata in WWW-Authenticate", proof: []string{"TestSessionChallengesTwice"}},
	{ref: "P 2.2", asks: "the same for OAUTHBEARER over IMAP and SMTP", notHere: "IMAP and SMTP are Mailcow's; Muu speaks JMAP"},
	{ref: "P 3.1", asks: "the issuer is an https URL without userinfo, query or fragment; metadata as JSON at the well-known path", proof: []string{"TestOAuthMetadata", "TestIssuerSetIsClosed"}},
	{ref: "P 3.2", asks: "the metadata has the required properties, and its issuer is the one asked for", proof: []string{"TestOAuthMetadata", "TestIssuerSetIsClosed"}},
	{ref: "P 3.3.1", asks: "protected_resources covers every resource", proof: []string{"TestOAuthMetadata"}},
	{ref: "P 3.3.2", asks: "dpop_signing_alg_values_supported", proof: []string{"TestOAuthMetadata"}},
	{ref: "P 3.3.3", asks: "revocation_endpoint_auth_methods_supported includes none", proof: []string{"TestOAuthMetadata"}},

	// --- Registration ---
	{ref: "P 4.1", asks: "open registration, with these properties", proof: []string{"TestRegistrationOverHTTP", "TestRegistrationIsWhatTheProfileAsks"}},
	{ref: "P 4.1", asks: "dpop_bound_access_tokens is enforced", proof: []string{"TestTokenRequestsAreRefused", "TestResourceRequestsAreRefused"}},
	{ref: "P 4.2", asks: "redirect URIs: loopback or a private-use scheme with a dot, no .., no fragment; else invalid_redirect_uri", proof: []string{"TestRedirectGrammar", "TestRegistrationIsWhatTheProfileAsks"}},
	{ref: "P 4.2", asks: "http://127.0.0.1/ and http://[::1]/ are allowed", proof: []string{"TestLoopbackHasToBeAllowed"},
		deviation: "off unless the operator says so (MUU_OAUTH_LOOPBACK): spec 5.4"},
	{ref: "P 4.3", asks: "a missing property is invalid_client_metadata", proof: []string{"TestRegistrationIsWhatTheProfileAsks"}},
	{ref: "P 4.4", asks: "no client secret; what was accepted is returned", proof: []string{"TestRegistrationOverHTTP", "TestRegistrationKeepsWhatItKnows"}},
	{ref: "P 4.5", asks: "a client id lasts as long as its refresh tokens", proof: []string{"TestSessionSurvivesANewClientID", "TestClientIDCarriesTheRegistration"},
		deviation: "taking a master key out ends the ids it sealed; the app registers again and keeps its session: spec 5.3"},
	{ref: "P 4.5", asks: "careful with resource exhaustion", proof: []string{"TestAppLimitsCountIPv6ByNetwork", "TestRegistrationOverHTTP"}},

	// --- Authorization ---
	{ref: "P 5.1, 5.4", asks: "every parameter is there and valid, and none twice but resource", proof: []string{"TestParseRequest", "TestParseRequestRefusals"}},
	{ref: "P 5.1", asks: "the redirect is identical, but for the port of a loopback", proof: []string{"TestRedirectExactMatch"}},
	{ref: "P 5.1", asks: "unknown parameters are ignored", proof: []string{"TestParseRequest"}},
	{ref: "P 5.2", asks: "resource is verified, or invalid_target", proof: []string{"TestParseRequestRefusals"},
		deviation: "it is also required, where the profile lets it out: spec A-S22"},
	{ref: "P 5.2", asks: "bare host names as a resource", notHere: "they name IMAP and SMTP hosts"},
	{ref: "P 5.4", asks: "a request whose client or redirect is not valid redirects nowhere, and the person is told", proof: []string{"TestBadRequestsDoNotRedirect"}},
	{ref: "P 5.4", asks: "other refusals go back to the app with an error", proof: []string{"TestBadRequestsDoNotRedirect", "TestParseRequestRefusals"}},
	{ref: "P 5.5", asks: "a code lasts ten minutes and is used once", proof: []string{"TestCodeExpires", "TestCodeReplayWithProofEndsTheSession"}},
	{ref: "P 5.5", asks: "the person is told what went wrong and what to do", proof: []string{"TestSigninTextsAreComplete", "TestSigninPage"}},

	// --- Tokens ---
	{ref: "P 6.1", asks: "the exchange carries the verifier, and is refused without it", proof: []string{"TestParseExchange", "TestOnlyWhoAskedCanRedeem", "TestCodeReplayWithoutProofIsInert"}},
	{ref: "P 6.2", asks: "token_type, expires_in, scope and refresh_token in the answer", proof: []string{"TestExchangeGivesASession"}},
	{ref: "P 6.2", asks: "errors are 400, invalid_client too", proof: []string{"TestTokenRequestsAreRefused", "TestSigningOutBadly"},
		deviation: "but 429 for too many requests and 503 when nothing could be decided, so that no app throws its tokens away for that: spec 5.7"},
	{ref: "P 6.4", asks: "a replayed refresh token is noticed", proof: []string{"TestReplacedTokenEndsTheSession", "TestSupersededRevokesBeforeProof"}},
	{ref: "P 6.4", asks: "the previous refresh token works until the new one is seen in use", proof: []string{"TestRotationRules", "TestOldAccessTokenDoesNotConfirm", "TestFailedRequestDoesNotConfirm"}},
	{ref: "P 6.4", asks: "presenting it gives the same new refresh token, never another", proof: []string{"TestLostResponseReturnsSameRefreshToken"}},
	{ref: "P 6.4", asks: "and an access token with the same rights", proof: []string{"TestRetryVoidsTheUndeliveredAccessToken"}},
	{ref: "P 6.4", asks: "being superseded is looked at before anything else", proof: []string{"TestSupersededRevokesBeforeProof"}},
	{ref: "P 6.4", asks: "at the revocation endpoint too it ends the authorization", proof: []string{"TestSigningOut"}},
	{ref: "P 6.4", asks: "requests about one authorization are atomic", proof: []string{"TestConcurrentRefreshSingleGeneration", "TestAnAppThatRefreshesTwiceAtOnce"}},
	{ref: "P 6.5", asks: "access tokens last ten minutes at least, and should an hour", proof: []string{"TestAccessTTLIsTheOperators"}},
	{ref: "P 6.5", asks: "refresh tokens do not expire unless unused for thirty days at least", proof: []string{"TestDeviceSessionSettings", "TestTiedSession"},
		deviation: "a session nobody has used once is kept a day, and a limited one ends after a week: spec 5.8, 5.19"},
	{ref: "P 6.5", asks: "revoking closes what was open", proof: []string{"TestDeviceStream", "TestRevokedDeviceTokensDieOthersLive"}},

	// --- Using them ---
	{ref: "P 7.2", asks: "the token works at every URL the resource hands out", proof: []string{"TestSessionURLsUseSessionHost", "TestShortTokensOfAPhoneEndWithIt"}},
	{ref: "P 7.3", asks: "no user name is required with the token", proof: []string{"TestExchangeGivesASession"}},
	{ref: "P 7.4", asks: "a token for IMAP or SMTP is a bearer one", notHere: "there is no such resource"},
	{ref: "P 7.4, 9", asks: "DPoP may not be required of a client", proof: []string{"TestTokenRequestsAreRefused"},
		deviation: "it is always required: a token in a log must open nothing. An app of the profile without DPoP cannot sign in: spec 2.2-9, A-S3"},
	{ref: "P 8", asks: "the mail scope is supported", proof: []string{"TestScopesByWayOfSigningIn", "TestEveryMethodHasAScope"}},
	{ref: "P 9", asks: "tokens are not accepted without TLS", proof: []string{"TestHTUSchemeNeverFromHeader", "TestExternalURLThatCannotBeAnIssuer"}},
	{ref: "P 9", asks: "what a client says of itself is untrusted, escaped and never fetched", proof: []string{"TestHostileNamesAreText", "TestRegistrationKeepsWhatItKnows"}},
	{ref: "P 9", asks: "the page says that the client is not verified", proof: []string{"TestUnknownAppIsShownAsOne"}},
	{ref: "P 9", asks: "no request is granted without the person", proof: []string{"TestAuthorizeCSRF", "TestSignInAsABrowserWould"}},
	{ref: "P 9", asks: "repeated retries over rotations are a sign of theft", proof: []string{"TestRepeatedRetriesRevoke"}},
	{ref: "P 10.1.5", asks: "the mail scope is everything the server does with mail", proof: []string{"TestScopesByWayOfSigningIn"}},
	{ref: "P 10.3.1", asks: "webpush-vapid belongs to the mail scope", proof: []string{"TestEveryMethodHasAScope"},
		deviation: "it is behind Muu's own push scope: spec 2.2-11, 5.11"},

	// --- DPoP ---
	{ref: "D 4.2, 4.3", asks: "one DPoP header, a JWT with typ, alg, jwk, jti, htm, htu, iat, and every check of the list", proof: []string{"TestProofIsCheckedPointByPoint", "TestProofsOfTheRFC"}},
	{ref: "D 4.2, 11.6", asks: "only an asymmetric algorithm, and no private key in jwk", proof: []string{"TestProofIsCheckedPointByPoint"}},
	{ref: "D 4.3", asks: "htu is normalized before it is compared", proof: []string{"TestNormalizeURI"}},
	{ref: "D 5", asks: "token_type DPoP, and the refresh token bound to the key", proof: []string{"TestExchangeGivesASession", "TestForgedTokenCannotRevoke", "TestRefusedRefreshChangesNothing"}},
	{ref: "D 5.2", asks: "a client that registered for DPoP cannot do without", proof: []string{"TestTokenRequestsAreRefused"}},
	{ref: "D 6", asks: "the resource knows the key of a token, and checks it", proof: []string{"TestResourceRequestsAreRefused"}},
	{ref: "D 6.1", asks: "jkt is the RFC 7638 thumbprint", proof: []string{"TestProofsOfTheRFC"}},
	{ref: "D 6.2", asks: "token introspection", notHere: "there is no introspection endpoint: muud is its own resource"},
	{ref: "D 7, 7.1", asks: "ath, and nothing is served unless every check passes", proof: []string{"TestProofBoundToAccessToken", "TestResourceRequestsAreRefused"}},
	{ref: "D 7.1", asks: "the challenge says error and algs", proof: []string{"TestResourceRequestsAreRefused", "TestSessionChallengesTwice"}},
	{ref: "D 7.2", asks: "a bound token is refused as Bearer", proof: []string{"TestSchemeSelectsKind"}},
	{ref: "D 8, 9", asks: "unpredictable nonces, one header, an old one refused, and one server's not good for the other", proof: []string{"TestProofIsCheckedPointByPoint", "TestTokenRequestsAreRefused", "TestRestartInvalidatesProofs", "TestARestartInvalidatesEveryProof"}},
	{ref: "D 10", asks: "dpop_jkt binds the code", proof: []string{"TestOnlyWhoAskedCanRedeem", "TestTokenRequestsAreRefused"},
		deviation: "it is also required, where the RFC makes it optional: spec 5.6"},
	{ref: "D 10.1", asks: "pushed authorization requests", notHere: "there is no such endpoint, and the metadata names none"},
	{ref: "D 11.1", asks: "proofs last a short time, and are used once", proof: []string{"TestProofReplayRefused", "TestReplays", "TestReplaysAreBoundedForEachOwner"}},
	{ref: "D 11.3", asks: "no proof without a nonce", proof: []string{"TestProofIsCheckedPointByPoint"}},
	{ref: "D 11.5", asks: "typ is dpop+jwt", proof: []string{"TestProofIsCheckedPointByPoint"}},
}

// TestProfileConformance prints the matrix, and keeps every clause honest.
func TestProfileConformance(t *testing.T) {
	t.Parallel()
	there := testsOf(t, ".", "../oauth", "../store")
	for _, c := range clauses {
		t.Run(c.ref+" "+c.asks, func(t *testing.T) {
			if (len(c.proof) == 0) == (c.notHere == "") {
				t.Fatal("a clause has tests, or a reason why it is not about this server, and not both")
			}
			for _, name := range c.proof {
				if !there[name] {
					t.Errorf("there is no %s", name)
				}
			}
			switch {
			case c.notHere != "":
				t.Skip("not here: " + c.notHere)
			case c.deviation != "":
				t.Log("deviation: " + c.deviation)
			}
		})
	}
}

// testsOf is the names of the tests of some packages. Whether they pass is theirs to
// say, in the same run.
func testsOf(t *testing.T, dirs ...string) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	for _, dir := range dirs {
		files, err := filepath.Glob(filepath.Join(dir, "*_test.go"))
		if err != nil || len(files) == 0 {
			t.Fatalf("%s: %d files, %v", dir, len(files), err)
		}
		for _, name := range files {
			f, err := parser.ParseFile(token.NewFileSet(), name, nil, parser.SkipObjectResolution)
			if err != nil {
				t.Fatal(err)
			}
			for _, d := range f.Decls {
				if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv == nil && strings.HasPrefix(fn.Name.Name, "Test") {
					out[fn.Name.Name] = true
				}
			}
		}
	}
	return out
}
