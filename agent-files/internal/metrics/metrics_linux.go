package metrics

import (
	"context"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

func sample(ctx context.Context) (report, error) {
	proc := os.DirFS("/proc")
	host := os.DirFS("/")
	r := report{before: cpuTicks(proc)}
	if err := sampleInterval(ctx); err != nil {
		return r, err
	}
	r.after = cpuTicks(proc)
	r.readProc(proc)
	for _, line := range strings.Split(readText(host, "etc/os-release"), "\n") {
		if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
			r.osName = strings.Trim(v, `'"`)
		}
	}
	r.virt = readText(host, "run/systemd/container")
	if r.virt == "" {
		r.virt = virtualization(readText(host, "sys/class/dmi/id/sys_vendor") + " " + readText(host, "sys/class/dmi/id/product_name"))
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	for _, line := range strings.Split(readText(proc, "self/mounts"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		switch fields[2] {
		case "tmpfs", "devtmpfs", "squashfs", "proc", "sysfs", "cgroup", "cgroup2", "devpts", "autofs":
			continue
		}
		if ctx.Err() != nil {
			return r, ctx.Err()
		}
		name := unescape.Replace(fields[1])
		var stats unix.Statfs_t
		if unix.Statfs(name, &stats) == nil {
			r.disk(name, stats.Blocks*uint64(stats.Bsize), stats.Bfree*uint64(stats.Bsize))
		}
		if len(r.disks) >= 256 {
			break
		}
	}
	return r, nil
}
