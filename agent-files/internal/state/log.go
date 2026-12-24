package state

import (
	"os"
	"path/filepath"
)

const logLimit = 1 << 20

// Log is a log file in the private directory. A full one is kept as
// agent.log.old, so what the Agent says takes two megabytes at most.
type Log struct {
	name string
	file *os.File
	size int64
}

func OpenLog(dir string) (*Log, error) {
	if err := EnsurePrivate(dir); err != nil {
		return nil, err
	}
	l := &Log{name: filepath.Join(dir, "agent.log")}
	return l, l.open()
}

func (l *Log) open() error {
	f, err := os.OpenFile(l.name, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	l.file, l.size = f, info.Size()
	return nil
}

// Write is called by the log package, one message at a time.
func (l *Log) Write(message []byte) (int, error) {
	if l.size+int64(len(message)) > logLimit {
		l.file.Close()
		// Somebody may be reading it. The next message tries again.
		os.Rename(l.name, l.name+".old")
		if err := l.open(); err != nil {
			return 0, err
		}
	}
	n, err := l.file.Write(message)
	l.size += int64(n)
	return n, err
}

func (l *Log) Close() error { return l.file.Close() }
