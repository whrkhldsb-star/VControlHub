package metrics

import (
	"bufio"
	"io"
	"io/fs"
	"strconv"
	"strings"
	"time"
)

// fs.FS lets fixtures exercise the kernel text formats on every build host.
func readText(root fs.FS, name string) string {
	f, err := root.Open(name)
	if err != nil {
		return ""
	}
	defer f.Close()
	data, _ := io.ReadAll(io.LimitReader(f, 1<<20))
	return strings.TrimSpace(string(data))
}

func cpuTicks(root fs.FS) ticks {
	line, _, _ := strings.Cut(readText(root, "stat"), "\n")
	fields := strings.Fields(line)
	if len(fields) < 6 || fields[0] != "cpu" {
		return ticks{}
	}
	var cpu ticks
	for i, s := range fields[1:] {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return ticks{}
		}
		cpu.total += n
		if i == 3 || i == 4 {
			cpu.idle += n
		}
	}
	return cpu
}

func sockets(root fs.FS, protocol string) string {
	count := 0
	read := false
	for _, name := range []string{"net/" + protocol, "net/" + protocol + "6"} {
		f, err := root.Open(name)
		if err != nil {
			continue
		}
		read = true
		s := bufio.NewScanner(f)
		s.Scan()
		for s.Scan() {
			count++
		}
		f.Close()
		if s.Err() != nil {
			return ""
		}
	}
	if !read {
		return ""
	}
	return strconv.Itoa(count)
}

func (r *report) readProc(root fs.FS) {
	if fields := strings.Fields(readText(root, "loadavg")); len(fields) >= 3 {
		r.load = strings.Join(fields[:3], " ")
	}
	if fields := strings.Fields(readText(root, "uptime")); len(fields) > 0 {
		seconds, _ := strconv.ParseFloat(fields[0], 64)
		r.uptime = time.Duration(seconds * float64(time.Second))
	}
	for _, line := range strings.Split(readText(root, "meminfo"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		n, _ := strconv.ParseUint(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			r.total = n / 1024
		case "MemAvailable:":
			r.available = n / 1024
		case "SwapTotal:":
			r.swap = n / 1024
		case "SwapFree:":
			r.freeSwap = n / 1024
		}
	}
	for _, line := range strings.Split(readText(root, "net/dev"), "\n") {
		name, data, ok := strings.Cut(line, ":")
		fields := strings.Fields(data)
		if !ok || len(fields) < 9 || strings.TrimSpace(name) == "lo" {
			continue
		}
		rx, e1 := strconv.ParseUint(fields[0], 10, 64)
		tx, e2 := strconv.ParseUint(fields[8], 10, 64)
		if e1 == nil && e2 == nil {
			r.adapter(name, rx, tx)
		}
	}
	r.kernel = readText(root, "sys/kernel/osrelease")
	for _, line := range strings.Split(readText(root, "cpuinfo"), "\n") {
		k, v, _ := strings.Cut(line, ":")
		switch strings.TrimSpace(k) {
		case "model name", "Hardware", "cpu model":
			r.cpu = strings.TrimSpace(v)
		}
		if r.cpu != "" {
			break
		}
	}
	if entries, err := fs.ReadDir(root, "."); err == nil {
		count := 0
		for _, e := range entries {
			if _, err := strconv.Atoi(e.Name()); e.IsDir() && err == nil {
				count++
			}
		}
		r.procs = strconv.Itoa(count)
	}
	r.tcp, r.udp = sockets(root, "tcp"), sockets(root, "udp")
}
