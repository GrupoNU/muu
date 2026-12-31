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
	"sync"
	"sync/atomic"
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
	}
	draw.Draw(pictures["line across a 4096"], image.Rect(0, 2000, 4096, 2002), image.NewUniform(navy), image.Point{}, draw.Src)
	for _, side := range []int{512, 4096} {
		for _, dot := range []int{1, 2, 8} {
			pictures[fmt.Sprintf("dot of %d in %d", dot, side)] = dotIn(side, dot)
		}
	}
	for name, picture := range pictures {
		t.Run(name, func(t *testing.T) {
			// What is decoded, its copy, and the one without its corners; and as much as a
			// few canvases for what is drawn.
			pixels := uint64(picture.Rect.Dx()) * uint64(picture.Rect.Dy()) * 4 >> 20
			ceiling := 3*pixels + 24
			if raceDetector && pixels > 16 && name != "dot of 1 in 4096" {
				t.Skip("minutes under the race detector; one of this size runs")
			}
			body := encodePNG(t, picture)
			for _, spec := range brandingIconSpecs {
				if raceDetector && pixels > 16 && spec.name != "icon-maskable-512" {
					continue
				}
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
				// A second is what it takes, and ten under the race detector.
				if took > 40*time.Second {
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

// Many ask at once for the icons of a brand: each is drawn once, not many at the same
// time, and again only when the file is another.
func TestAnIconIsDrawnOnce(t *testing.T) {
	root := t.TempDir()
	brand := map[string]any{"icon": "icon.png"}
	writeBrand(t, root, "once.test", brand, map[string][]byte{"icon.png": encodePNG(t, sampleMarks["dark mark"]())})
	var clock atomic.Int64
	clock.Store(time.Now().UnixNano())
	store := newBrandingStore(root, discardLogger(), func() time.Time { return time.Unix(0, clock.Load()) })
	var draws, now, most atomic.Int64
	store.render = func(logo *image.RGBA, spec iconSpec, primary string) ([]byte, error) {
		draws.Add(1)
		if at := now.Add(1); at > most.Load() {
			most.Store(at)
		}
		defer now.Add(-1)
		time.Sleep(20 * time.Millisecond)
		return renderBrandingIcon(logo, spec, primary)
	}
	askAll := func() {
		var wg sync.WaitGroup
		for range 10 {
			for _, spec := range brandingIconSpecs {
				wg.Go(func() {
					if body, etag := store.icon("once.test", spec); len(body) == 0 || etag != bytesETag(body) {
						t.Errorf("%s: %d bytes with the tag %s", spec.name, len(body), etag)
					}
				})
			}
		}
		wg.Wait()
	}
	each := int64(len(brandingIconSpecs))
	askAll()
	if draws.Load() != each || most.Load() > drawnAtOnce {
		t.Errorf("%d drawn, %d at once; want %d, and %d at once", draws.Load(), most.Load(), each, drawnAtOnce)
	}
	clock.Add(int64(brandingCacheTTL + time.Second))
	askAll()
	if draws.Load() != each {
		t.Errorf("%d drawn a minute later, for the same file; want %d", draws.Load(), each)
	}
	writeBrand(t, root, "once.test", brand, map[string][]byte{"icon.png": encodePNG(t, sampleMarks["light mark"]())})
	clock.Add(int64(brandingCacheTTL + time.Second))
	askAll()
	if draws.Load() != 2*each {
		t.Errorf("%d drawn with another file, want %d", draws.Load(), 2*each)
	}
	if len(store.icons) != int(each) {
		t.Errorf("%d icons are kept, want those of the last file: %d", len(store.icons), each)
	}
}

// A picture with a good header and broken pixels gets Muu's icon, and is not decoded
// for each one that asks.
func TestABrokenPictureIsDecodedOnce(t *testing.T) {
	root := t.TempDir()
	whole := encodePNG(t, sampleMarks["photo"]())
	writeBrand(t, root, "broken.test", map[string]any{"icon": "icon.png"}, map[string][]byte{"icon.png": whole[:len(whole)/2]})
	store := newBrandingStore(root, discardLogger(), nil)
	spec := brandingIconSpecs[0]
	want, _ := defaultIcon(spec)
	if got, _ := store.icon("broken.test", spec); string(got) != string(want) {
		t.Error("it is not Muu's icon")
	}
	if len(store.icons) != 1 || len(store.avatars) != 1 {
		t.Errorf("%d icons and %d avatars are kept, want one of each", len(store.icons), len(store.avatars))
	}
}
