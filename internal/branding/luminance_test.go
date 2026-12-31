package branding

import (
	"image"
	"math/rand/v2"
	"testing"
)

// other hides the kind of an image, for it to be read pixel by pixel.
type other struct{ image.Image }

// The fast way of reading a picture says what the plain one does.
func TestTheTwoWaysOfReadingALuminanceAgree(t *testing.T) {
	img := image.NewRGBA(image.Rect(3, 5, 260, 262))
	random := rand.New(rand.NewPCG(1, 2))
	for i := 0; i < len(img.Pix); i += 4 {
		alpha := random.IntN(256)
		for c := range 3 {
			img.Pix[i+c] = uint8(random.IntN(alpha + 1))
		}
		img.Pix[i+3] = uint8(alpha)
	}
	part, _ := img.SubImage(image.Rect(10, 10, 100, 60)).(*image.RGBA)
	for _, picture := range []*image.RGBA{img, part, image.NewRGBA(image.Rect(0, 0, 4, 4))} {
		fast, ok := MeanIconLuminance(picture)
		plain, plainOK := MeanIconLuminance(other{picture})
		if fast != plain || ok != plainOK {
			t.Errorf("fast says %v %v, plain says %v %v", fast, ok, plain, plainOK)
		}
	}
}
