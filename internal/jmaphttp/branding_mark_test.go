package jmaphttp

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The pictures companies bring, drawn here: none is anybody's.
var sampleMarks = map[string]func() *image.NRGBA{
	"full square": func() *image.NRGBA {
		return paint(400, 400, func(x, y int) color.NRGBA {
			if x > 90 && x < 310 && y > 120 && y < 280 {
				return cream
			}
			return navy
		})
	},
	"round on transparent": func() *image.NRGBA {
		return paint(300, 300, func(x, y int) color.NRGBA {
			switch r := math.Hypot(float64(x)-149.5, float64(y)-149.5); {
			case r < 60:
				return cream
			case r < 149:
				return navy
			}
			return color.NRGBA{}
		})
	},
	"round on white": func() *image.NRGBA {
		return paint(300, 300, func(x, y int) color.NRGBA {
			switch r := math.Hypot(float64(x)-149.5, float64(y)-149.5); {
			case r < 50:
				return cream
			case r < 125:
				return navy
			}
			return paper
		})
	},
	"dark mark": func() *image.NRGBA { return markIn(navy, color.NRGBA{}) },
	"light mark": func() *image.NRGBA {
		return markIn(cream, color.NRGBA{})
	},
	"wordmark": func() *image.NRGBA {
		return paint(800, 100, func(x, y int) color.NRGBA {
			if y > 10 && y < 90 && x%80 < 55 {
				return navy
			}
			return color.NRGBA{}
		})
	},
	"short wordmark": func() *image.NRGBA {
		return paint(300, 120, func(x, y int) color.NRGBA {
			if y > 10 && y < 110 && x%75 < 55 {
				return navy
			}
			return color.NRGBA{}
		})
	},
	"photo": func() *image.NRGBA {
		return paint(320, 240, func(x, y int) color.NRGBA {
			return color.NRGBA{R: uint8(x * 255 / 320), G: uint8(y * 255 / 240), B: 120, A: 255}
		})
	},
}

var (
	navy  = color.NRGBA{R: 20, G: 40, B: 110, A: 255}
	paper = color.NRGBA{R: 255, G: 255, B: 255, A: 255}
	cream = color.NRGBA{R: 250, G: 240, B: 215, A: 255}
)

func paint(w, h int, at func(x, y int) color.NRGBA) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetNRGBA(x, y, at(x, y))
		}
	}
	return img
}

// markIn is a cross that reaches the four sides, with a corner of its own.
func markIn(ink, ground color.NRGBA) *image.NRGBA {
	return paint(240, 240, func(x, y int) color.NRGBA {
		if x > 90 && x < 150 || y > 90 && y < 150 || x > 200 && y < 40 {
			return ink
		}
		return ground
	})
}

func near(a, b color.NRGBA) bool {
	d := func(x, y uint8) int { return max(int(x)-int(y), int(y)-int(x)) }
	return d(a.R, b.R) < 12 && d(a.G, b.G) < 12 && d(a.B, b.B) < 12 && d(a.A, b.A) < 12
}

func servedIcon(t *testing.T, body []byte, name string) image.Image {
	t.Helper()
	root := t.TempDir()
	writeBrand(t, root, "marks.test", map[string]any{
		"name": "Marks", "icon": "icon.png", "colors": map[string]string{"primary": "#0f766e"},
	}, map[string][]byte{"icon.png": body})
	return decodePNG(t, getIcon(t, brandingServer(t, root), "marks.test", name))
}

// What the phone app shows is the inner circle of 80%, and outside of it there is
// never anything but the plate.
func TestMaskableIconsAreMadeForACircle(t *testing.T) {
	cases := map[string]struct {
		plate color.NRGBA
		// How far the drawing reaches, over the circle that is seen.
		reach float64
	}{
		"full square":    {navy, 0.85},
		"dark mark":      {paper, breath},
		"light mark":     {color.NRGBA{R: 0x0f, G: 0x76, B: 0x6e, A: 255}, breath},
		"short wordmark": {paper, breath},
	}
	for name, want := range cases {
		t.Run(name, func(t *testing.T) {
			img := servedIcon(t, encodePNG(t, sampleMarks[name]()), "icon-maskable-512")
			var reach float64
			for y := range 512 {
				for x := range 512 {
					if near(nrgbaAt(img, x, y), want.plate) {
						continue
					}
					reach = math.Max(reach, math.Hypot(float64(x)-255.5, float64(y)-255.5)/(256*maskableSafe))
				}
			}
			if reach > 1.01 {
				t.Errorf("it reaches %.2f of the circle, and is cut", reach)
			}
			if math.Abs(reach-want.reach) > 0.03 {
				t.Errorf("it reaches %.2f of the circle, want %.2f", reach, want.reach)
			}
		})
	}
}

// A round logo is the circle: no ring is left around it, and what is outside of the
// circle has the colour of its edge, for a rounding of a pixel not to show another.
func TestARoundLogoFillsTheCircle(t *testing.T) {
	for _, name := range []string{"round on transparent", "round on white"} {
		img := servedIcon(t, encodePNG(t, sampleMarks[name]()), "icon-maskable-512")
		for y := range 512 {
			for x := range 512 {
				if r := math.Hypot(float64(x)-255.5, float64(y)-255.5); r > 256*maskableSafe*0.6 && !near(nrgbaAt(img, x, y), navy) {
					t.Fatalf("%s: (%d,%d) is %v, want the colour of the edge of the logo", name, x, y, nrgbaAt(img, x, y))
				}
			}
		}
		for i := range 24 {
			angle := 2 * math.Pi * float64(i) / 24
			x, y := int(256+0.97*256*maskableSafe*math.Cos(angle)), int(256+0.97*256*maskableSafe*math.Sin(angle))
			if c := nrgbaAt(img, x, y); !near(c, navy) {
				t.Errorf("%s: at %d° the edge of the circle is %v, want the logo", name, i*15, c)
			}
		}
	}
}

// A photograph is whole inside the circle: any of it may be what matters.
func TestAPhotographIsNotCut(t *testing.T) {
	img := servedIcon(t, encodePNG(t, sampleMarks["photo"]()), "icon-maskable-512")
	// Its corners are at 3-4-5 from the middle.
	r := 256 * maskableSafe * breath * 0.97
	for _, corner := range [][2]float64{{-0.8, -0.6}, {0.8, -0.6}, {-0.8, 0.6}, {0.8, 0.6}} {
		if c := nrgbaAt(img, int(256+r*corner[0]), int(256+r*corner[1])); near(c, paper) || near(c, color.NRGBA{R: 0x0f, G: 0x76, B: 0x6e, A: 255}) {
			t.Errorf("the corner %v is plate", corner)
		}
	}
}

// An image that brings its ground goes to the edges of every icon, and any other is
// drawn as it always was.
func TestAFullSquareGoesEdgeToEdge(t *testing.T) {
	var asJPEG bytes.Buffer
	if err := jpeg.Encode(&asJPEG, sampleMarks["full square"](), &jpeg.Options{Quality: 80}); err != nil {
		t.Fatal(err)
	}
	for format, body := range map[string][]byte{"png": encodePNG(t, sampleMarks["full square"]()), "jpeg": asJPEG.Bytes()} {
		for _, spec := range brandingIconSpecs {
			img := servedIcon(t, body, spec.name)
			last := spec.size - 1
			for _, at := range [][2]int{{0, 0}, {last, 0}, {0, last}, {last, last}, {spec.size / 2, 0}, {0, spec.size / 2}} {
				if c := nrgbaAt(img, at[0], at[1]); !near(c, navy) {
					t.Errorf("%s from a %s: %v is %v, want the ground of the logo", spec.name, format, at, c)
				}
			}
			if c := nrgbaAt(img, spec.size/2, spec.size/2); !near(c, cream) {
				t.Errorf("%s from a %s: the middle is %v, want the drawing", spec.name, format, c)
			}
		}
	}
	for _, name := range []string{"dark mark", "photo", "wordmark"} {
		if c := nrgbaAt(servedIcon(t, encodePNG(t, sampleMarks[name]()), "icon-512"), 0, 0); c.A != 0 {
			t.Errorf("%s: the corner of icon-512 is %v, want it transparent", name, c)
		}
	}
}

func TestTheDocumentSaysHowToShowTheCompany(t *testing.T) {
	document := func(icon []byte, file map[string]any) (doc Branding) {
		t.Helper()
		root := t.TempDir()
		files := map[string][]byte{}
		if icon != nil {
			files["icon.png"] = icon
		}
		writeBrand(t, root, "doc.test", file, files)
		req := httptest.NewRequest(http.MethodGet, PathBranding, nil)
		req.Host = "doc.test"
		rec := httptest.NewRecorder()
		brandingServer(t, root).Handler().ServeHTTP(rec, req)
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}
	with := map[string]any{"name": "Doc", "icon": "icon.png"}

	square := document(encodePNG(t, sampleMarks["full square"]()), with)
	if square.Avatar == nil || square.Avatar.Plate != "#14286e" || square.Avatar.URL == "" {
		t.Fatalf("avatar = %+v, want a picture on the ground of the logo", square.Avatar)
	}
	other := document(encodePNG(t, sampleMarks["dark mark"]()), with)
	if other.Avatar == nil || other.Avatar.URL == square.Avatar.URL {
		t.Errorf("two pictures have one address, and a phone would keep the first: %+v", other.Avatar)
	}
	if long := document(encodePNG(t, sampleMarks["wordmark"]()), with); long.Avatar == nil || long.Avatar.URL != "" {
		t.Errorf("a wordmark that cannot be read at this size: %+v, want no picture", long.Avatar)
	}
	if short := document(encodePNG(t, sampleMarks["short wordmark"]()), with); short.Avatar == nil || short.Avatar.URL == "" {
		t.Errorf("a wordmark that can be read: %+v, want it", short.Avatar)
	}
	if none := document(nil, map[string]any{"name": "Doc"}); none.Avatar != nil {
		t.Errorf("a brand without a picture: %+v, want nothing", none.Avatar)
	}
}
