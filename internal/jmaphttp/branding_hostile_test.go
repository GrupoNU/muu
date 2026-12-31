package jmaphttp

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"math"
	"runtime"
	"testing"
	"time"
)

// dotIn is a square with nothing but a dot of this side in it.
func dotIn(side, dot int) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, side, side))
	at := side/3 + 1
	draw.Draw(img, image.Rect(at, at, at+dot, at+dot), image.NewUniform(navy), image.Point{}, draw.Src)
	return img
}

// spent runs something and says what it allocated, all of it, and how long it took.
func spent(run func()) (megabytes uint64, took time.Duration) {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	start := time.Now()
	run()
	took = time.Since(start)
	runtime.ReadMemStats(&after)
	return (after.TotalAlloc - before.TotalAlloc) >> 20, took
}

// Anybody can ask for an icon, and what an administrator uploaded decides what it
// costs: whatever the picture is, that has a ceiling. A dot in an empty square was
// scaled until the dot filled the circle, with the whole square around it.
func TestNoPictureCostsMoreThanItsSize(t *testing.T) {
	pictures := map[string]*image.NRGBA{
		"empty 512":          image.NewNRGBA(image.Rect(0, 0, 512, 512)),
		"empty 4096":         image.NewNRGBA(image.Rect(0, 0, 4096, 4096)),
		"line 4096x1":        solidImage(4096, 1, navy),
		"line 1x4096":        solidImage(1, 4096, navy),
		"line across a 4096": image.NewNRGBA(image.Rect(0, 0, 4096, 4096)),
		"disc of 4096": paint(4096, 4096, func(x, y int) color.NRGBA {
			if math.Hypot(float64(x)-2047.5, float64(y)-2047.5) < 2040 {
				return navy
			}
			return color.NRGBA{}
		}),
		"photo of 4096": paint(4096, 4096, func(x, y int) color.NRGBA {
			return color.NRGBA{R: uint8(x / 16), G: uint8(y / 16), B: 120, A: 255}
		}),
	}
	draw.Draw(pictures["line across a 4096"], image.Rect(0, 2000, 4096, 2002), image.NewUniform(navy), image.Point{}, draw.Src)
	for _, side := range []int{512, 4096} {
		for _, dot := range []int{1, 2, 8} {
			pictures[fmt.Sprintf("dot of %d in %d", dot, side)] = dotIn(side, dot)
		}
	}
	for name, picture := range pictures {
		t.Run(name, func(t *testing.T) {
			body := encodePNG(t, picture)
			// What is decoded, its copy, and the one without its corners; and as much as a
			// few canvases for what is drawn.
			pixels := uint64(picture.Rect.Dx()) * uint64(picture.Rect.Dy()) * 4 >> 20
			ceiling := 3*pixels + 24
			for _, spec := range brandingIconSpecs {
				var err error
				megabytes, took := spent(func() {
					var logo *image.RGBA
					if logo, err = decodeBrandingLogo(body); err == nil {
						_, err = renderBrandingIcon(logo, spec, "#0f766e")
					}
				})
				if err != nil {
					t.Fatal(err)
				}
				t.Logf("%s: %d MB, %v", spec.name, megabytes, took.Round(time.Millisecond))
				if megabytes > ceiling {
					t.Errorf("%s allocates %d MB, want %d at most", spec.name, megabytes, ceiling)
				}
				// Under the race detector on a busy machine; a second is what it takes.
				if took > 20*time.Second {
					t.Errorf("%s takes %v", spec.name, took)
				}
			}
		})
	}
}

// A pixel that somebody left in a corner is not part of the drawing.
func TestAStrayPixelDoesNotDecideTheScale(t *testing.T) {
	alone := paint(512, 512, func(x, y int) color.NRGBA {
		if math.Hypot(float64(x)-200, float64(y)-200) < 80 {
			return navy
		}
		return color.NRGBA{}
	})
	stray := image.NewNRGBA(alone.Rect)
	copy(stray.Pix, alone.Pix)
	draw.Draw(stray, image.Rect(508, 508, 510, 510), image.NewUniform(navy), image.Point{}, draw.Src)
	want := servedIcon(t, encodePNG(t, alone), "icon-maskable-512")
	got := servedIcon(t, encodePNG(t, stray), "icon-maskable-512")
	for y := range 512 {
		for x := range 512 {
			if !near(nrgbaAt(got, x, y), nrgbaAt(want, x, y)) {
				t.Fatalf("(%d,%d) is %v with a stray pixel and %v without", x, y, nrgbaAt(got, x, y), nrgbaAt(want, x, y))
			}
		}
	}
}

// Dots that are the drawing stay: each is little of it, and they are all there is.
func TestADrawingMadeOfDotsIsWhole(t *testing.T) {
	dots := image.NewRGBA(image.Rect(0, 0, 300, 300))
	for y := 10; y < 300; y += 7 {
		for x := 10; x < 300; x += 7 {
			dots.Set(x, y, navy)
		}
	}
	if m := measure(dots); m.radius < 190 {
		t.Errorf("the circle of the dots has a radius of %.0f, want the one around them all", m.radius)
	}
}

// The logos companies bring are drawn as they were before the ceilings.
func TestTheSampleLogosAreDrawnAsBefore(t *testing.T) {
	want := map[string]string{
		"round on transparent": "11aa00bbdcaa4c9f",
		"round on white":       "fbedd2821818aebc",
		"dark mark":            "1bdf91524124e0a0",
		"light mark":           "d13cfec99f9538e0",
		"wordmark":             "bcfab771523ccdf2",
		"short wordmark":       "7173ad1841f5f4b5",
		"photo":                "ff4ed2d6110eef7d",
		"full square":          "ee60a56033741910",
	}
	for name, draws := range sampleMarks {
		sum := sha256.New()
		served := sha256.New()
		for _, spec := range brandingIconSpecs {
			logo, err := decodeBrandingLogo(encodePNG(t, draws()))
			if err != nil {
				t.Fatal(err)
			}
			body, err := renderBrandingIcon(logo, spec, "#0f766e")
			if err != nil {
				t.Fatal(err)
			}
			served.Write(body)
			img := decodePNG(t, body)
			pixels := image.NewNRGBA(img.Bounds())
			draw.Draw(pixels, pixels.Rect, img, image.Point{}, draw.Src)
			sum.Write(pixels.Pix)
		}
		t.Logf("%q: files %s", name, hex.EncodeToString(served.Sum(nil))[:16])
		if got := hex.EncodeToString(sum.Sum(nil))[:16]; got != want[name] {
			t.Errorf("%q: %q, want %q", name, got, want[name])
		}
	}
}
