package jmap

// SetError is one entry of a /set response's notCreated, notUpdated or
// notDestroyed (RFC 8620 §5.3), for the methods that are not about mail;
// internal/jmap/mail has its own, with the additions of RFC 8621 and 9661.
type SetError struct {
	Type        string `json:"type"`
	Description string `json:"description,omitempty"`
	// Properties lists every property that was invalid.
	Properties []string `json:"properties,omitempty"`
}

// The SetError types these methods use, by their RFC 8620 §5.3 names.
const (
	SetErrForbidden         = "forbidden"
	SetErrOverQuota         = "overQuota"
	SetErrRateLimit         = "rateLimit"
	SetErrNotFound          = "notFound"
	SetErrInvalidPatch      = "invalidPatch"
	SetErrInvalidProperties = "invalidProperties"
	SetErrServerFail        = "serverFail"
)
