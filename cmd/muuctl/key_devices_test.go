package main

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/store"
)

type fakeDeviceKeys struct {
	keys []store.SealedDeviceKey
	err  error
}

func (f *fakeDeviceKeys) SealedDeviceKeys(_ context.Context, after int64, limit int) ([]store.SealedDeviceKey, error) {
	var page []store.SealedDeviceKey
	for _, k := range f.keys {
		if k.SessionID > after && len(page) < limit {
			page = append(page, k)
		}
	}
	return page, f.err
}

func (f *fakeDeviceKeys) ResealDeviceKey(_ context.Context, id int64, was, sealed []byte) error {
	i := slices.IndexFunc(f.keys, func(k store.SealedDeviceKey) bool { return k.SessionID == id && bytes.Equal(k.Sealed, was) })
	f.keys[i].Sealed = sealed
	return nil
}

// Without this, taking the old master key out would sign every phone out.
func TestKeyRotateReachesThePhones(t *testing.T) {
	t.Parallel()
	ring := func(ids ...crypto.KeyID) *crypto.Keyring {
		var keys []crypto.Key
		for _, id := range ids {
			k, err := crypto.NewKey(id, bytes.Repeat([]byte{byte(id)}, crypto.KeySize))
			if err != nil {
				t.Fatal(err)
			}
			keys = append(keys, k)
		}
		kr, err := crypto.NewKeyring(keys...)
		if err != nil {
			t.Fatal(err)
		}
		return kr
	}
	before, during, after := ring(1), ring(2, 1), ring(2)
	st := &fakeDeviceKeys{}
	for i := range int64(deviceKeyPage + 3) { // more than one page
		id := "dv_" + strings.Repeat("a", int(i%7)+1)
		sealed, err := before.Seal([]byte("key of "+id), crypto.SessionAAD(id))
		if err != nil {
			t.Fatal(err)
		}
		st.keys = append(st.keys, store.SealedDeviceKey{SessionID: i + 1, PublicID: id, Sealed: sealed})
	}
	st.keys[4].Sealed = []byte("damaged")
	var stdout, stderr bytes.Buffer
	e := &env{stdout: &stdout, stderr: &stderr}

	n, failed, err := resealDevices(context.Background(), e, st, during, true)
	if n != len(st.keys)-1 || failed != 1 || err != nil || !strings.Contains(stderr.String(), st.keys[4].PublicID) {
		t.Errorf("dry run: %d re-sealed, %d failed, %v\n%s", n, failed, err, &stderr)
	}
	if _, err := after.Open(st.keys[0].Sealed, crypto.SessionAAD(st.keys[0].PublicID)); err == nil {
		t.Fatal("a dry run wrote")
	}
	if n, failed, err := resealDevices(context.Background(), e, st, during, false); n != len(st.keys)-1 || failed != 1 || err != nil {
		t.Errorf("%d re-sealed, %d failed, %v", n, failed, err)
	}
	for i, k := range st.keys {
		if got, err := after.Open(k.Sealed, crypto.SessionAAD(k.PublicID)); i != 4 && (err != nil || string(got) != "key of "+k.PublicID) {
			t.Fatalf("session %d under the new key alone: %q %v", k.SessionID, got, err)
		}
	}
	if n, _, _ := resealDevices(context.Background(), e, st, during, false); n != 0 {
		t.Errorf("a second pass re-sealed %d", n)
	}
	st.err = errors.New("down")
	if _, _, err := resealDevices(context.Background(), e, st, during, false); err == nil {
		t.Error("a store that does not answer passed for no phones")
	}
}
