package metrics

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
	"unicode/utf8"
)

func check(t *testing.T, raw string) {
	t.Helper()
	if len(raw) > 64000 || !utf8.ValidString(raw) {
		t.Fatal("invalid or oversized metrics")
	}
	markers := regexp.MustCompile(`(?m)^===\w+===$`).FindAllString(raw, -1)
	if strings.Join(markers, ",") != "===CPU===,===MEM===,===SWAP===,===DISK===,===LOAD===,===NET===,===SYS===" {
		t.Fatal(markers)
	}
	var cores, idle, total, mem, used, available int64
	var l1, l2, l3 float64
	n, err := fmt.Sscanf(raw, "===CPU===\n%d\n%f %f %f\n%d %d\n===MEM===\n%d %d %d", &cores, &l1, &l2, &l3, &idle, &total, &mem, &used, &available)
	if err != nil || n != 9 || cores < 1 || idle < 0 || idle > total || total <= 0 || mem <= 0 || mem != used+available {
		t.Fatal("unusable CPU or memory", n, err)
	}
}

func TestNativeMonitorSample(t *testing.T) {
	raw, err := Collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	check(t, raw)
	if !strings.Contains(raw, "===SYS===\narch=") || !strings.Contains(raw, "\nkernel=") || !strings.Contains(raw, "\nprocs=") {
		t.Fatal("missing host facts")
	}
}

func TestProcMonitorSample(t *testing.T) {
	root := fstest.MapFS{
		"stat":     {Data: []byte("cpu  1 2 3 40 4 5 6 7\ncpu0 0")},
		"loadavg":  {Data: []byte("1.00 2.00 3.00 2/100 321")},
		"meminfo":  {Data: []byte("MemTotal: 8192 kB\nMemAvailable: 2048 kB\nSwapTotal: 4096 kB\nSwapFree: 3072 kB")},
		"uptime":   {Data: []byte("90060.0 0.0")},
		"net/dev":  {Data: []byte(" lo: 1 2 3 4 5 6 7 8 9\n eth0: 987 0 0 0 0 0 0 0 321")},
		"net/tcp":  {Data: []byte("header\nsock\nsock\n")},
		"net/tcp6": {Data: []byte("header\nsock\n")},
		"net/udp":  {Data: []byte("header\n")},
		"1/status": {Data: nil},
		"cpuinfo":  {Data: []byte("model name : test processor")},
	}
	r := report{before: cpuTicks(root)}
	root["stat"].Data = []byte("cpu 2 3 4 44 5 6 7 8")
	r.after = cpuTicks(root)
	r.readProc(root)
	for range 256 {
		r.disk(strings.Repeat("d", 256), 20<<30, 8<<30)
	}
	raw := r.format()
	check(t, raw)
	for _, value := range []string{"1.00 2.00 3.00\n5 11", "8 6 2\n===SWAP===\n4 1", "20.0G 12.0G 60", "===LOAD===\nup 1 day, 1:01, 0 users\n===NET===", "eth0 987 321", "cpu=test processor", "procs=1\ntcp=3\nudp=0"} {
		if !strings.Contains(raw, value) {
			t.Error("missing", value)
		}
	}
}

func TestWindowsProductName(t *testing.T) {
	for _, test := range []struct {
		name  string
		build uint32
		want  string
	}{
		{"Windows 10 Pro", 26100, "Windows 11 Pro"},
		{"Windows 10 Pro", 19045, "Windows 10 Pro"},
		{"Windows Server 2025 Datacenter", 26100, "Windows Server 2025 Datacenter"},
	} {
		if got := windowsProduct(test.name, test.build); got != test.want {
			t.Errorf("%s, build %d: %s", test.name, test.build, got)
		}
	}
}

func TestSkipRemoteAndUserspaceMounts(t *testing.T) {
	for _, kind := range []string{"nfs", "nfs4", "cifs", "smb3", "smbfs", "fuse", "fuse.sshfs", "fuse.rclone", "fuseblk", "autofs", "sshfs", "glusterfs", "ceph", "lustre", "9p", "davfs", "tmpfs"} {
		if !skipMount(kind) {
			t.Errorf("would call statfs on %s", kind)
		}
	}
	for _, kind := range []string{"ext4", "xfs", "btrfs", "overlay"} {
		if skipMount(kind) {
			t.Errorf("excluded local filesystem %s", kind)
		}
	}
}
