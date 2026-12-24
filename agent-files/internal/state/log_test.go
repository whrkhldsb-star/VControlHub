package state

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestLogKeepsTheLastFullFileAndGoesOnAfterARestart(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	name := filepath.Join(dir, "agent.log")
	write := func(l *Log, text string) {
		t.Helper()
		if _, err := l.Write([]byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(name string) []byte {
		t.Helper()
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	for _, text := range []string{"first\n", "second\n"} {
		l, err := OpenLog(dir)
		if err != nil {
			t.Fatal(err)
		}
		write(l, text)
		l.Close()
	}
	if got := read(name); string(got) != "first\nsecond\n" {
		t.Fatalf("%q", got)
	}
	l, err := OpenLog(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	line := string(bytes.Repeat([]byte("x"), 99)) + "\n"
	for range 3 * logLimit / len(line) {
		write(l, line)
	}
	for _, name := range []string{name, name + ".old"} {
		if data := read(name); len(data) == 0 || len(data) > logLimit || !bytes.HasSuffix(data, []byte(line)) {
			t.Fatal(name, len(data))
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 2 {
		t.Fatal(entries, err)
	}
}
