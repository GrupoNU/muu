package relay

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"slices"
	"strings"
)

// RememberKeys compares the seal keys with those this relay has used before,
// listed in the file at path, and adds the new ones to it.
//
// It is how a lost key is noticed. A request cannot say so: anybody can write one
// that names a key that never existed. But a key that was here yesterday, is not
// here today and was not listed as retired, is a mistake in the key file, and the
// time to hear about it is before serving a single request with it.
//
// The file holds the names and the check bytes that every endpoint shows anyway.
func (s *Sealer) RememberKeys(path string) error {
	raw, err := os.ReadFile(path) //nolint:gosec // the operator names the directory
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("relay: reading the list of known seal keys: %w", err)
	}
	known := map[string]string{}
	for line := range strings.Lines(string(raw)) {
		if kid, check, ok := strings.Cut(strings.TrimSpace(line), " "); ok {
			known[kid] = check
		}
	}
	for kid, check := range known {
		if s.retired[kid] {
			continue
		}
		key, here := s.keys[kid]
		if !here || hex.EncodeToString(key.check[:]) != check {
			return fmt.Errorf("relay: seal key %q has been in use and the key file no longer has it, or has another "+
				"one under its name. Every endpoint sealed with it would fail: restore the file. "+
				"If the key was given up on purpose, list it as %s:%s. If you do not recognize the name, it is %s "+
				"that is damaged: delete that file, and it will be made again", kid, retiredPrefix, kid, path)
		}
	}
	for kid, key := range s.keys {
		known[kid] = hex.EncodeToString(key.check[:])
	}
	var list bytes.Buffer
	for _, kid := range slices.Sorted(maps.Keys(known)) {
		fmt.Fprintf(&list, "%s %s\n", kid, known[kid])
	}
	if bytes.Equal(list.Bytes(), raw) {
		return nil
	}
	if err := replaceFile(path, list.Bytes()); err != nil {
		return fmt.Errorf("relay: writing the list of known seal keys: %w", err)
	}
	return nil
}
