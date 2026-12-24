package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Revocations is the relay's only persistent state (L2-push §10.4): the hashes
// of revoked registration ids, each kept until its endpoint would have expired.
// A line says that something was revoked and when that stops mattering; it does
// not say what, whose or by whom.
//
// The file is append-only while the relay runs, one writer, one instance. It is
// rewritten only when it is opened, to drop what has expired.
type Revocations struct {
	mu      sync.Mutex
	file    *os.File
	size    int64 // length of the part known to be good
	entries map[[sha256.Size]byte]time.Time
}

// maxRevocations bounds the list, about 50 MB of it. Each entry took somebody a
// registration, so it is out of reach of an honest relay; full, it confirms no more
// revocations, which the device tries again, and their endpoints expire by
// themselves. It never drops one it has confirmed.
const maxRevocations = 500_000

// OpenRevocations loads the list, creating it if it does not exist.
//
// A last line without a newline is a write the process did not finish, so its
// revocation was never confirmed to anyone, and it is dropped. Any other damage
// is an error: ignoring a line would silently bring an endpoint back to life.
func OpenRevocations(path string, now time.Time) (*Revocations, error) {
	r := &Revocations{entries: make(map[[sha256.Size]byte]time.Time)}
	raw, err := os.ReadFile(path) //nolint:gosec // the operator names the file
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("relay: reading the revocation list: %w", err)
	}
	complete := raw[:bytes.LastIndexByte(raw, '\n')+1]
	line := 0
	for entry := range strings.Lines(string(complete)) {
		line++
		id, expires, err := parseRevocation(strings.TrimSpace(entry))
		if err != nil {
			return nil, fmt.Errorf("relay: the revocation list is damaged at line %d; restore it from a copy", line)
		}
		if expires.After(now) {
			r.entries[id] = expires
		}
	}
	if err := r.rewrite(path); err != nil {
		return nil, err
	}
	return r, nil
}

// rewrite replaces the file with the live entries and leaves it open for
// appending.
func (r *Revocations) rewrite(path string) error {
	var b bytes.Buffer
	for id, expires := range r.entries {
		b.WriteString(formatRevocation(id, expires))
	}
	if err := replaceFile(path, b.Bytes()); err != nil {
		return fmt.Errorf("relay: writing the revocation list: %w", err)
	}
	var err error
	r.file, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600) //nolint:gosec // the operator names the file
	if err != nil {
		return fmt.Errorf("relay: opening the revocation list: %w", err)
	}
	r.size = int64(b.Len())
	return nil
}

// replaceFile puts content at path so that a crash leaves either the old file or
// the new one.
func replaceFile(path string, content []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".new-*")
	if err != nil {
		return err
	}
	_, err = tmp.Write(content)
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	// Make the rename itself survive a power cut. Not every system can sync a
	// directory; where it cannot, the older file may reappear.
	if dir, err := os.Open(filepath.Dir(path)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

func formatRevocation(id [sha256.Size]byte, expires time.Time) string {
	return hex.EncodeToString(id[:]) + " " + strconv.FormatInt(expires.Unix(), 10) + "\n"
}

func parseRevocation(line string) (id [sha256.Size]byte, expires time.Time, err error) {
	hash, stamp, ok := strings.Cut(line, " ")
	raw, hexErr := hex.DecodeString(hash)
	seconds, numErr := strconv.ParseInt(stamp, 10, 64)
	if !ok || hexErr != nil || numErr != nil || len(raw) != len(id) {
		return id, expires, errors.New("relay: malformed revocation")
	}
	copy(id[:], raw)
	return id, time.Unix(seconds, 0), nil
}

// revoke records id until expires. It returns once the entry is on disk; an
// error means it may not be, and the caller must not confirm it.
func (r *Revocations) revoke(id registrationID, expires time.Time) error {
	hash := sha256.Sum256(id[:])
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.entries[hash]; ok {
		return nil
	}
	if len(r.entries) >= maxRevocations {
		return errors.New("relay: the revocation list is full")
	}
	n, err := r.file.WriteString(formatRevocation(hash, expires))
	if err == nil {
		err = r.file.Sync()
	}
	if err != nil {
		// Take back a partial line, or the next one would be glued to it.
		_ = r.file.Truncate(r.size)
		return fmt.Errorf("relay: writing a revocation: %w", err)
	}
	r.size += int64(n)
	r.entries[hash] = expires
	return nil
}

func (r *Revocations) revoked(id registrationID) bool {
	hash := sha256.Sum256(id[:])
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.entries[hash]
	return ok
}

func (r *Revocations) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.entries)
}

// sweep forgets entries whose endpoint has expired by itself.
func (r *Revocations) sweep(now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, expires := range r.entries {
		if !expires.After(now) {
			delete(r.entries, id)
		}
	}
}

// Close releases the file.
func (r *Revocations) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.file.Close()
}
