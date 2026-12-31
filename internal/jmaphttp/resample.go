package jmaphttp

import (
	"image"
	"math"
)

// A small, dependency-free raster resampler for the branded PWA icons.
//
// # Why hand-written
//
// golang.org/x/image/draw has exactly this, and is not vendored. The vendor
// tree is hermetic (ADR-001: go-imap is pinned and patched in place; nothing
// enters vendor/ for convenience), so the choice was between adding a
// dependency for two loops and writing the two loops. The loops are below,
// separable (one axis at a time), and pinned by unit tests that state the
// arithmetic outright: a 2x2 checkerboard shrunk to 1x1 is the mean, and a
// scale of 1 is byte-identical.
//
// # Filters
//
// Shrinking uses an area average (a "box" filter): every source pixel
// contributes to the destination pixel in proportion to how much of it the
// destination covers. It is the correct filter for shrinking a logo — no
// aliasing, no dropped thin strokes — and it is exact for integer ratios.
//
// Growing uses bilinear interpolation between the two nearest source pixels
// with pixel-center alignment. A logo that arrives smaller than 512 px is
// already lossy; bilinear keeps its edges soft rather than blocky.
//
// # Premultiplied alpha
//
// Everything here operates on *image.RGBA, which Go defines as
// alpha-PREMULTIPLIED. That is not incidental: averaging straight (non-
// premultiplied) color next to a transparent pixel drags the transparent
// pixel's meaningless color — usually black — into the edge, and every
// anti-aliased logo edge acquires a dark fringe. In premultiplied space a
// transparent pixel is (0,0,0,0) and contributes nothing, which is what
// "transparent" means. The PNG encoder un-premultiplies on the way out.

// resampleRGBA returns src scaled to w by h.
//
// w and h must be positive; the result is a fresh image whose bounds start at
// the origin. A scale of exactly 1 on both axes returns a pixel-for-pixel copy.
func resampleRGBA(src *image.RGBA, w, h int) *image.RGBA {
	return resampleWindow(src, w, h, image.Rectangle{Max: image.Pt(w, h)})
}

// resampleWindow returns one part of src scaled to w by h: the same pixels that
// resampleRGBA has there, in an image of the size of the part.
//
// Nothing larger is ever made. What a scale asks for has no ceiling (a dot that has to
// fill an icon asks for a picture of 50,000 pixels a side), and what is seen of it does.
func resampleWindow(src *image.RGBA, w, h int, part image.Rectangle) *image.RGBA {
	part = part.Intersect(image.Rectangle{Max: image.Pt(w, h)})
	if part.Empty() {
		return image.NewRGBA(image.Rectangle{})
	}
	if src.Bounds().Empty() {
		return image.NewRGBA(image.Rect(0, 0, part.Dx(), part.Dy()))
	}
	// Two separable passes: width first, then height. The intermediate image is as wide
	// as the part, and has the rows of the source that the second pass reads.
	columns := axisTaps(src.Bounds().Dx(), w, part.Min.X, part.Max.X)
	rows := axisTaps(src.Bounds().Dy(), h, part.Min.Y, part.Max.Y)
	last := rows[len(rows)-1]
	top, bottom := rows[0].start, last.start+len(last.weights)
	return resampleRows(resampleColumns(src, columns, top, bottom), rows, top)
}

// tap describes which source samples feed one destination sample along an
// axis: the index of the first source sample and the weight of each
// consecutive one. Weights sum to 1.
type tap struct {
	start   int
	weights []float64
}

// axisTaps computes the resampling taps for one axis, those of the destination
// samples in [from, to).
func axisTaps(srcLen, dstLen, from, to int) []tap {
	taps := make([]tap, to-from)
	switch {
	case dstLen == srcLen:
		// Identity, stated explicitly so a scale of 1 cannot drift by a
		// rounding error: one tap, weight exactly 1.
		for i := range taps {
			taps[i] = tap{start: from + i, weights: []float64{1}}
		}
	case dstLen < srcLen:
		// Area average. Destination sample i covers the source interval
		// [i*scale, (i+1)*scale); each source sample is weighted by the length
		// of its overlap with that interval.
		scale := float64(srcLen) / float64(dstLen)
		for i := range taps {
			lo := float64(from+i) * scale
			hi := float64(from+i+1) * scale
			first := int(math.Floor(lo))
			last := int(math.Ceil(hi)) - 1
			if last >= srcLen {
				last = srcLen - 1
			}
			weights := make([]float64, 0, last-first+1)
			sum := 0.0
			for j := first; j <= last; j++ {
				overlap := math.Min(hi, float64(j+1)) - math.Max(lo, float64(j))
				if overlap < 0 {
					overlap = 0
				}
				weights = append(weights, overlap)
				sum += overlap
			}
			for k := range weights {
				weights[k] /= sum
			}
			taps[i] = tap{start: first, weights: weights}
		}
	default:
		// Bilinear, pixel-center aligned: destination center (i+0.5) maps to
		// source coordinate (i+0.5)*scale, and the sample sits between the two
		// source pixels whose centers bracket it. Edges clamp.
		scale := float64(srcLen) / float64(dstLen)
		for i := range taps {
			pos := (float64(from+i)+0.5)*scale - 0.5
			if pos < 0 {
				pos = 0
			}
			j0 := int(math.Floor(pos))
			if j0 > srcLen-1 {
				j0 = srcLen - 1
			}
			t := pos - float64(j0)
			if j0 == srcLen-1 {
				taps[i] = tap{start: j0, weights: []float64{1}}
				continue
			}
			taps[i] = tap{start: j0, weights: []float64{1 - t, t}}
		}
	}
	return taps
}

// resampleColumns is the first pass: the rows of src in [top, bottom), with a column
// for each tap.
func resampleColumns(src *image.RGBA, taps []tap, top, bottom int) *image.RGBA {
	b := src.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, len(taps), bottom-top))
	for y := range bottom - top {
		for x, tp := range taps {
			blend(dst.Pix[dst.PixOffset(x, y):], src.Pix[src.PixOffset(b.Min.X+tp.start, b.Min.Y+top+y):], 4, tp.weights)
		}
	}
	return dst
}

// resampleRows is the second: a row for each tap, over what the first one left, whose
// first row is top.
func resampleRows(src *image.RGBA, taps []tap, top int) *image.RGBA {
	w := src.Bounds().Dx()
	dst := image.NewRGBA(image.Rect(0, 0, w, len(taps)))
	for y, tp := range taps {
		for x := range w {
			blend(dst.Pix[dst.PixOffset(x, y):], src.Pix[src.PixOffset(x, tp.start-top):], src.Stride, tp.weights)
		}
	}
	return dst
}

// blend writes one pixel: the weighted sum of those that are step bytes apart in src.
func blend(dst, src []uint8, step int, weights []float64) {
	var acc [4]float64
	for k, w := range weights {
		p := src[k*step:]
		for c := range acc {
			acc[c] += w * float64(p[c])
		}
	}
	for c := range acc {
		dst[c] = clampByte(acc[c])
	}
}

// clampByte rounds to the nearest integer and clamps to [0, 255].
func clampByte(v float64) uint8 {
	r := math.Round(v)
	if r < 0 {
		return 0
	}
	if r > 255 {
		return 255
	}
	return uint8(r)
}
