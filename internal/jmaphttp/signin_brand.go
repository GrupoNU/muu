package jmaphttp

import (
	"bytes"
	"fmt"
	"image"
	"slices"
	"strings"
	"sync"

	"github.com/GrupoNU/muu/internal/branding"
)

// The brand of a host, as the sign-in page wears it.
//
// The colors reach the page as a stylesheet and the page shows text in them, so
// every pair is held to WCAG AA here (4.5:1), whatever the operator chose: the
// web app gives the same guarantee for its own palette
// (packages/core/src/branding/palette.ts).

// signinBrand is one host's brand, ready to render.
type signinBrand struct {
	Name string
	// Logo is the picture in the header, "" for none. Plate says what goes
	// behind it: "" nothing, "light" or "tint". Wide marks a wordmark, which
	// already says the name.
	Logo  string
	Plate string
	Wide  bool
	// Default is Muu's own brand, whose mark is drawn in the page.
	Default bool
	Support string
	// CSS is the stylesheet's version.
	CSS string

	css   []byte
	short string
}

// signinBrands keeps the last one built for each host. Only issuers get here,
// so it is bounded by the configuration.
type signinBrands struct {
	mu    sync.Mutex
	built map[string]builtBrand
}

type builtBrand struct {
	etag  string
	brand signinBrand
}

func (b *signinBrands) of(host string, src *brandingStore) signinBrand {
	entry := src.resolveEntry(host)
	// The document's tag plus the picture's: replacing a logo under the same
	// name changes only the second.
	etag := entry.etag + entry.iconSum
	b.mu.Lock()
	defer b.mu.Unlock()
	if got, ok := b.built[host]; ok && got.etag == etag {
		return got.brand
	}
	brand := buildSigninBrand(host, entry.doc, src)
	if b.built == nil {
		b.built = make(map[string]builtBrand)
	}
	b.built[host] = builtBrand{etag: etag, brand: brand}
	return brand
}

func buildSigninBrand(host string, doc Branding, src *brandingStore) signinBrand {
	b := signinBrand{Name: doc.Name, short: doc.ShortName, Default: doc.Default, Support: normalizeSupport(doc.SupportURL)}
	light, dark := signinPalettes(doc)
	b.css = signinStylesheet(light, dark)
	b.CSS = signinCSSVersion(b.css)

	// A square mark next to the name reads at any size, so it goes first; a
	// wordmark needs the background it was drawn for, or a plate.
	onDark := light.heroInk == inkLight
	switch {
	case doc.IconURL != "":
		b.Logo = doc.IconURL
		b.Plate = "tint"
		if img := src.decodeAsset(host, doc.IconURL); img != nil && branding.IconIsDark(img) == onDark {
			b.Plate = "light"
			if !onDark {
				b.Plate = ""
			}
		}
	case onDark && doc.LogoDarkURL != "":
		b.Logo = doc.LogoDarkURL
	case doc.LogoURL != "":
		b.Logo = doc.LogoURL
		if onDark {
			b.Plate = "light"
		}
	}
	if b.Logo != "" && b.Logo != doc.IconURL {
		if img := src.decodeAsset(host, b.Logo); img != nil {
			size := img.Bounds().Size()
			b.Wide = size.X*10 > size.Y*16
		}
	}
	return b
}

// decodeAsset reads the picture behind one of the document's own URLs, nil when
// it cannot be decoded (WebP).
func (b *brandingStore) decodeAsset(host, url string) image.Image {
	body, _, err := b.openAsset(host, strings.TrimPrefix(url, brandingAssetURL(host, "")))
	if err != nil || ValidateBrandingIconSource(body) != nil {
		return nil
	}
	img, _, err := image.Decode(bytes.NewReader(body))
	if err != nil {
		return nil
	}
	return img
}

// The page's fixed colors, the web app's (THEME_SURFACES in palette.ts).
const (
	inkLight = "#ffffff"
	inkDark  = "#0d0f17"

	surfaceLight = "#ffffff"
	canvasLight  = "#f6f7fb"
	surfaceDark  = "#151824"
	canvasDark   = "#0d0f17"

	// minContrast is WCAG 2.2 §1.4.3 for text of any size.
	minContrast = 4.5
	// minButtonContrast sets a button off from the page. Its label is what
	// identifies it, so WCAG asks nothing of the fill (§1.4.11).
	minButtonContrast = 2
)

// signinPalette is one theme's colors that come from the brand.
type signinPalette struct {
	// accent is for text and edges; button is a fill.
	accent, button, onButton   string
	heroFrom, heroTo, heroInk  string
	surface, canvas, scheme    string
	text, muted, border, error string
}

func signinPalettes(doc Branding) (light, dark signinPalette) {
	// Colors are made sure of here too, although they were when the brand was
	// read: they go into a stylesheet, where anything else would be CSS.
	own := DefaultBranding().Colors
	for _, c := range []struct {
		color    *string
		fallback string
	}{
		{&doc.Colors.Primary, own.Primary}, {&doc.Colors.OnPrimary, own.OnPrimary},
		{&doc.Colors.SplashFrom, own.SplashFrom}, {&doc.Colors.SplashTo, own.SplashTo},
	} {
		if *c.color = normalizeHexColor(*c.color); *c.color == "" {
			*c.color = c.fallback
		}
	}
	light = signinPalette{
		surface: surfaceLight, canvas: canvasLight, scheme: "light",
		text: "#12141d", muted: "#5c6273", border: "#7d8498", error: "#b3203a",
		accent: readable(doc.Colors.Primary, inkDark, surfaceLight, canvasLight),
	}
	dark = signinPalette{
		surface: surfaceDark, canvas: canvasDark, scheme: "dark",
		text: "#f4f6fb", muted: "#9aa2b8", border: "#737b91", error: "#ff8a9b",
		accent: readable(doc.Colors.Primary, inkLight, surfaceDark, canvasDark),
	}
	if neutral(doc.Colors.Primary) {
		// A black or grey brand has no hue to keep on the other theme, so it
		// inverts, as it does in the web app.
		dark.accent = "#e6e9ee"
	}
	light.button, dark.button = light.accent, dark.accent
	if contrast(light.accent, surfaceDark) >= minButtonContrast {
		// A fill does not have to be readable as text: the brand's own color
		// beats a paler one wherever it can be seen.
		dark.button = light.accent
	}
	light.onButton = inkOn(doc.Colors.OnPrimary, light.button)
	dark.onButton = inkOn(doc.Colors.OnPrimary, dark.button)

	light.heroFrom, light.heroTo, light.heroInk = hero(doc.Colors.SplashFrom, doc.Colors.SplashTo)
	dark.heroFrom, dark.heroTo, dark.heroInk = light.heroFrom, light.heroTo, light.heroInk
	if doc.Default {
		// Muu's own panel is a light one, and Muu's mark has a dark version.
		dark.heroFrom, dark.heroTo, dark.heroInk = "#1f2330", surfaceDark, inkLight
	}
	return light, dark
}

// readable moves color toward the ink until text in it can be read on every
// ground. A color that already can be is returned as it is.
func readable(color, ink string, grounds ...string) string {
	for step := range 51 {
		c := mix(color, ink, float64(step)/50)
		if !slices.ContainsFunc(grounds, func(g string) bool { return contrast(c, g) < minContrast }) {
			return c
		}
	}
	return ink
}

// inkOn is the text color on ground: the brand's own if it can be read.
func inkOn(hint, ground string) string {
	for _, c := range []string{hint, inkLight} {
		if contrast(c, ground) >= minContrast {
			return c
		}
	}
	return inkDark
}

// hero is the header's gradient and the ink that can be read all along it.
// Between two colors every channel, and so the luminance, stays between the
// ends; if no ink reads on both, the header is flat.
func hero(from, to string) (string, string, string) {
	for _, ink := range []string{inkLight, inkDark} {
		if contrast(ink, from) >= minContrast && contrast(ink, to) >= minContrast {
			return from, to, ink
		}
	}
	return from, from, inkOn("", from)
}

func signinStylesheet(light, dark signinPalette) []byte {
	vars := func(p signinPalette) string {
		return fmt.Sprintf("--accent:%s;--button:%s;--on-button:%s;--hero-from:%s;--hero-to:%s;--hero-ink:%s;"+
			"--surface:%s;--canvas:%s;--text:%s;--muted:%s;--border:%s;--error:%s;color-scheme:%s",
			p.accent, p.button, p.onButton, p.heroFrom, p.heroTo, p.heroInk,
			p.surface, p.canvas, p.text, p.muted, p.border, p.error, p.scheme)
	}
	var out bytes.Buffer
	fmt.Fprintf(&out, ":root{%s}\n@media (prefers-color-scheme:dark){:root{%s}}\n", vars(light), vars(dark))
	out.Write(signinCSS)
	return out.Bytes()
}

// contrast is the WCAG 2.2 contrast ratio of two normalized hex colors, 0 when
// either is not one.
func contrast(a, b string) float64 {
	la, okA := branding.HexLuminance(a)
	lb, okB := branding.HexLuminance(b)
	if !okA || !okB {
		return 0
	}
	return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
}

// neutral reports whether a color is a grey: its channels all but equal.
func neutral(hex string) bool {
	c, ok := parseHexColor(hex)
	return ok && max(c.R, c.G, c.B)-min(c.R, c.G, c.B) <= 12
}

// mix moves color toward another by amount (0..1).
func mix(color, toward string, amount float64) string {
	a, okA := parseHexColor(color)
	b, okB := parseHexColor(toward)
	if !okA || !okB {
		return toward
	}
	if amount == 0 {
		return color
	}
	ch := func(x, y uint8) uint8 { return uint8(float64(x) + (float64(y)-float64(x))*amount + 0.5) }
	return fmt.Sprintf("#%02x%02x%02x", ch(a.R, b.R), ch(a.G, b.G), ch(a.B, b.B))
}
