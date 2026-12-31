package jmaphttp

import (
	"image"
	"image/color"
	"math"
)

// What a brand's picture is made of, to place it where only a circle is seen.
//
// The phone app shows a company in a circle, like any person, and Android launchers
// keep the inner circle of a maskable icon. So the maskable icon is composed for that
// circle: nothing that is drawn falls outside, and what can fill it does.

// mark is a brand's picture, measured. Lengths are in its own pixels.
type mark struct {
	// ground is the color of an image that brings its own: opaque, with a border of
	// one color. The plate is that color, and nobody sees where the image ends.
	ground    color.NRGBA
	hasGround bool
	// The circle around everything that is drawn.
	x, y, radius float64
	// round: what is drawn is that circle itself, such as a seal.
	round bool
	// rim is the color of its edge all around, when that is one.
	rim    color.NRGBA
	hasRim bool
	// slim is the short side of what is drawn, over the diameter of its circle.
	slim float64
}

const (
	// maskableSafe is the part of a maskable icon that every launcher shows: a circle
	// of 80% of its side (W3C, Web App Manifest, "maskable").
	maskableSafe = 0.80
	// breath keeps a corner of a mark from touching the edge of the circle. What is a
	// circle itself has no need of it.
	breath = 0.94
	// slimmest is the least a mark may be to be read inside a circle: a quarter of its
	// diameter, some 9 points in the search bar of the app. A wordmark of four times
	// its height is under it, and the initials say more.
	slimmest = 0.25
	// groundTolerance is how far a border may be from its mean in any channel. A JPEG
	// of one flat color is not exactly flat.
	groundTolerance = 14
	// inkTolerance is how far from the ground a pixel is part of the drawing.
	inkTolerance = 28
	// measuredSide is enough to measure a mark, and keeps a 4096-pixel one cheap.
	measuredSide = 384
	// largest is how many times larger than the whole image fitted in the icon a drawing
	// is made to fill the circle. One that takes less than a tenth of its image stays
	// small: a dot says no more when it is a blot.
	largest = 8
	// A stray is a piece of the drawing with less than this part of its ink. Together
	// they are not more than strays, or what is made of dots would have none.
	stray, strays = 0.001, 0.02
)

// measure reads an image. One that is a photograph, or whose border has several
// colors, is all drawing: none of it may be cut.
func measure(img *image.RGBA) mark {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	shrink := math.Max(1, float64(max(w, h))/measuredSide)
	small := img
	if shrink > 1 {
		small = resampleRGBA(img, max(1, int(float64(w)/shrink)), max(1, int(float64(h)/shrink)))
	}
	sw, sh := small.Bounds().Dx(), small.Bounds().Dy()
	var m mark
	m.ground, m.hasGround = groundOf(small)

	opaque := small.Opaque()
	ink := make([]bool, sw*sh)
	for i := range ink {
		p := small.Pix[small.PixOffset(i%sw, i/sw):]
		if m.hasGround {
			ink[i] = farFrom(p, m.ground, inkTolerance)
		} else {
			// Of what is transparent, what can be seen.
			ink[i] = opaque || p[3] > 20
		}
	}
	withoutStrays(ink, sw)
	isInk := func(x, y int) bool { return ink[y*sw+x] }
	box := image.Rectangle{Min: image.Pt(sw, sh)}
	for y := range sh {
		for x := range sw {
			if isInk(x, y) {
				box.Min = image.Pt(min(box.Min.X, x), min(box.Min.Y, y))
				box.Max = image.Pt(max(box.Max.X, x+1), max(box.Max.Y, y+1))
			}
		}
	}
	if box.Empty() {
		// One flat color, or nothing at all.
		m.x, m.y, m.slim = float64(w)/2, float64(h)/2, 1
		return m
	}
	cx, cy := float64(box.Min.X+box.Max.X)/2, float64(box.Min.Y+box.Max.Y)/2
	var radius float64
	for y := box.Min.Y; y < box.Max.Y; y++ {
		for x := box.Min.X; x < box.Max.X; x++ {
			if isInk(x, y) {
				radius = math.Max(radius, math.Hypot(math.Abs(float64(x)+0.5-cx)+0.5, math.Abs(float64(y)+0.5-cy)+0.5))
			}
		}
	}
	const directions = 72
	filled := 0
	var rim [][]uint8
	for i := range directions {
		angle := 2 * math.Pi * float64(i) / directions
		x, y := int(cx+0.93*radius*math.Cos(angle)), int(cy+0.93*radius*math.Sin(angle))
		if x >= 0 && y >= 0 && x < sw && y < sh && isInk(x, y) {
			filled++
			rim = append(rim, small.Pix[small.PixOffset(x, y):])
		}
	}
	m.round = filled*100 >= directions*95
	if m.round {
		m.rim, m.hasRim = oneColor(rim)
	}
	m.slim = float64(min(box.Dx(), box.Dy())) / (2 * radius)
	// By the long side: the short one of a thin image is rounded by much.
	back := float64(max(w, h)) / float64(max(sw, sh))
	m.x, m.y, m.radius = cx*back, cy*back, radius*back
	return m
}

// withoutStrays takes out of the drawing the pixels that somebody left far from it.
func withoutStrays(ink []bool, width int) {
	total := 0
	var pieces [][]int
	seen := make([]bool, len(ink))
	for i := range ink {
		if !ink[i] || seen[i] {
			continue
		}
		seen[i] = true
		piece := []int{i}
		for next := 0; next < len(piece); next++ {
			at := piece[next]
			for y := max(0, at/width-1); y <= min(len(ink)/width-1, at/width+1); y++ {
				for x := max(0, at%width-1); x <= min(width-1, at%width+1); x++ {
					if j := y*width + x; ink[j] && !seen[j] {
						seen[j] = true
						piece = append(piece, j)
					}
				}
			}
		}
		total += len(piece)
		pieces = append(pieces, piece)
	}
	var loose []int
	for _, piece := range pieces {
		if float64(len(piece)) < stray*float64(total) {
			loose = append(loose, piece...)
		}
	}
	if float64(len(loose)) > strays*float64(total) {
		return
	}
	for _, i := range loose {
		ink[i] = false
	}
}

// groundOf is the color of the border of an opaque image, when it is one.
func groundOf(img *image.RGBA) (color.NRGBA, bool) {
	if !img.Opaque() {
		return color.NRGBA{}, false
	}
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	var border [][]uint8
	for x := range w {
		border = append(border, img.Pix[img.PixOffset(x, 0):], img.Pix[img.PixOffset(x, h-1):])
	}
	for y := range h {
		border = append(border, img.Pix[img.PixOffset(0, y):], img.Pix[img.PixOffset(w-1, y):])
	}
	return oneColor(border)
}

// oneColor is the mean of some pixels, if they are all about it.
func oneColor(pixels [][]uint8) (color.NRGBA, bool) {
	if len(pixels) == 0 {
		return color.NRGBA{}, false
	}
	var sum [3]int
	for _, p := range pixels {
		for c := range sum {
			sum[c] += int(p[c])
		}
	}
	n := len(pixels)
	mean := color.NRGBA{R: uint8(sum[0] / n), G: uint8(sum[1] / n), B: uint8(sum[2] / n), A: 255} //nolint:gosec // means of bytes
	for _, p := range pixels {
		if farFrom(p, mean, groundTolerance) {
			return color.NRGBA{}, false
		}
	}
	return mean, true
}

func farFrom(p []uint8, c color.NRGBA, tolerance int) bool {
	far := func(a, b uint8) bool { d := int(a) - int(b); return d > tolerance || -d > tolerance }
	return far(p[0], c.R) || far(p[1], c.G) || far(p[2], c.B)
}

// readable reports whether the mark says anything inside a circle of the size of an
// avatar.
func (m mark) readable() bool { return m.slim >= slimmest }

// plate is the color behind the mark, where there is one: its own ground, or the one
// it is seen on (iconPlateColor).
func (m mark) plate(img *image.RGBA, primaryHex string) color.NRGBA {
	if m.hasGround {
		return m.ground
	}
	return iconPlateColor(img, primaryHex)
}

// circlePlate is the plate of an icon made for a circle. Around a round logo it goes on
// with the color of its edge, or what is behind would show as a second ring.
func (m mark) circlePlate(img *image.RGBA, primaryHex string) color.NRGBA {
	if m.hasRim {
		return m.rim
	}
	return m.plate(img, primaryHex)
}

// onlyRound is the image without what is outside of its circle, for circlePlate to go
// up to it: the corners of its own ground, and its soft edge.
func (m mark) onlyRound(img *image.RGBA) *image.RGBA {
	if !m.hasRim {
		return img
	}
	out := image.NewRGBA(img.Bounds())
	within := m.radius * 0.985
	for y := range img.Bounds().Dy() {
		for x := range img.Bounds().Dx() {
			if math.Hypot(float64(x)+0.5-m.x, float64(y)+0.5-m.y) <= within {
				copy(out.Pix[out.PixOffset(x, y):][:4], img.Pix[img.PixOffset(x, y):][:4])
			}
		}
	}
	return out
}

// inCircle is the scale and the top left corner that put the mark in a circle of this
// diameter, in the middle of a square canvas.
func (m mark) inCircle(img *image.RGBA, canvas int, diameter float64) (scale, left, top float64) {
	w, h := float64(img.Bounds().Dx()), float64(img.Bounds().Dy())
	if m.radius == 0 {
		return float64(canvas) / math.Max(w, h), 0, 0
	}
	scale = diameter / 2 / m.radius
	if !m.round {
		scale *= breath
	}
	whole := float64(canvas) / math.Max(w, h)
	scale = math.Min(scale, largest*whole)
	if m.hasGround && !m.round {
		// Whoever drew it on a ground chose how much air it has. It is only made smaller,
		// if a corner of the drawing would fall outside.
		scale = math.Min(scale, whole)
	}
	middle := float64(canvas) / 2
	return scale, middle - m.x*scale, middle - m.y*scale
}
