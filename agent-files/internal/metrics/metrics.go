// Package metrics emits the Hub's section-delimited monitor and host-facts format.
package metrics

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"
)

const maxBytes = 64000

type ticks struct{ idle, total int64 }
type report struct {
	before, after                              ticks
	load                                       string
	total, available, swap, freeSwap           uint64
	disks, network                             []string
	uptime                                     time.Duration
	kernel, osName, cpu, virt, procs, tcp, udp string
}

func Collect(ctx context.Context) (string, error) {
	r, err := sample(ctx)
	if err != nil {
		return "", err
	}
	if r.total == 0 {
		return "", errors.New("memory metrics unavailable")
	}
	return r.format(), nil
}

func sampleInterval(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(500 * time.Millisecond):
		return nil
	}
}

func clean(v string) string {
	s := strings.ToValidUTF8(v, "")
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\x00", ""), "===", "")
	if len(s) > 256 {
		s = strings.ToValidUTF8(s[:256], "")
	}
	return strings.Join(strings.Fields(s), " ")
}

// Windows 11 still calls itself Windows 10 in the registry. The build number tells.
func windowsProduct(name string, build uint32) string {
	if edition, found := strings.CutPrefix(name, "Windows 10"); found && build >= 22000 {
		return "Windows 11" + edition
	}
	return name
}

// Avoid statfs on remote and userspace mounts. A blocked syscall can outlive
// the collection deadline and prevent subsequent metrics samples.
func skipMount(kind string) bool {
	switch kind {
	case "tmpfs", "devtmpfs", "squashfs", "proc", "sysfs", "cgroup", "cgroup2", "devpts",
		"nfs", "nfs4", "cifs", "smb3", "smbfs", "fuse", "fuseblk", "fusectl", "autofs",
		"sshfs", "glusterfs", "ceph", "lustre", "9p", "davfs":
		return true
	}
	return strings.HasPrefix(kind, "fuse.")
}

func (r *report) disk(name string, total, free uint64) {
	if total == 0 || free > total || len(r.disks) >= 256 {
		return
	}
	const gb = 1 << 30
	r.disks = append(r.disks, fmt.Sprintf("%.1fG %.1fG %.0f %s", float64(total)/gb, float64(total-free)/gb, 100*float64(total-free)/float64(total), strings.ReplaceAll(clean(name), " ", `\040`)))
}

func (r *report) adapter(name string, rx, tx uint64) {
	if len(r.network) < 5 && clean(name) != "" {
		r.network = append(r.network, fmt.Sprintf("%s %d %d", clean(name), rx, tx))
	}
}

func (r report) format() string {
	var b strings.Builder
	if r.load == "" {
		r.load = "0 0 0"
	}
	fmt.Fprintf(&b, "===CPU===\n%d\n%s\n", runtime.NumCPU(), clean(r.load))
	idle, total := r.after.idle-r.before.idle, r.after.total-r.before.total
	if r.before.total > 0 && total > 0 && idle >= -16 && idle <= total+16 {
		fmt.Fprintf(&b, "%d %d\n", max(0, min(idle, total)), total)
	} else {
		b.WriteString("unavailable\n")
	}
	fmt.Fprintf(&b, "===MEM===\n%d %d %d\n", r.total, r.total-min(r.available, r.total), r.available)
	fmt.Fprintf(&b, "===SWAP===\n%d %d\n===DISK===\n", r.swap, r.swap-min(r.freeSwap, r.swap))
	for _, row := range r.disks {
		if b.Len()+len(row) > maxBytes-5000 {
			break
		}
		fmt.Fprintln(&b, row)
	}
	hours := int64(r.uptime / time.Hour)
	unit := "days"
	if hours/24 == 1 {
		unit = "day"
	}
	// The hub extracts the duration between "up" and the user-count delimiter.
	fmt.Fprintf(&b, "===LOAD===\nup %d %s, %d:%02d, 0 users\n===NET===\n", hours/24, unit, hours%24, r.uptime/time.Minute%60)
	for _, row := range r.network {
		fmt.Fprintln(&b, row)
	}
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x86_64"
	case "arm64":
		arch = "aarch64"
	}
	fmt.Fprintf(&b, "===SYS===\narch=%s\nkernel=%s\nos=%s\ncpu=%s\nvirt=%s\nprocs=%s\ntcp=%s\nudp=%s\n",
		arch, clean(r.kernel), clean(r.osName), clean(r.cpu), clean(r.virt), r.procs, r.tcp, r.udp)
	return b.String()
}

func virtualization(signature string) string {
	signature = strings.ToLower(signature)
	for _, item := range [][2]string{{"kvm", "kvm"}, {"qemu", "kvm"}, {"standard pc", "kvm"}, {"vmware", "vmware"}, {"virtualbox", "oracle"}, {"xen", "xen"}, {"amazon ec2", "amazon"}, {"google", "google"}, {"microsoft corporation virtual machine", "microsoft"}} {
		if strings.Contains(signature, item[0]) {
			return item[1]
		}
	}
	return ""
}
