package metrics

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel       = windows.NewLazySystemDLL("kernel32.dll")
	ipHelper     = windows.NewLazySystemDLL("iphlpapi.dll")
	systemTimes  = kernel.NewProc("GetSystemTimes")
	memoryStatus = kernel.NewProc("GlobalMemoryStatusEx")
)

func windowsTicks() ticks {
	var idle, kernelTime, user int64
	ok, _, _ := systemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernelTime)), uintptr(unsafe.Pointer(&user)))
	if ok == 0 {
		return ticks{}
	}
	// Kernel time includes the idle process.
	return ticks{idle, kernelTime + user}
}

func regString(key, name string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, key, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, _ := k.GetStringValue(name)
	return v
}

func processes() string {
	h, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	var p windows.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	n := 0
	for err = windows.Process32First(h, &p); err == nil; err = windows.Process32Next(h, &p) {
		n++
	}
	return strconv.Itoa(n)
}

// The TCP/UDP tables start with a DWORD count. Limit allocation on busy hosts.
func connections(name string, class uintptr) string {
	proc := ipHelper.NewProc(name)
	total := uint32(0)
	for _, family := range []uintptr{windows.AF_INET, windows.AF_INET6} {
		var size uint32
		status, _, _ := proc.Call(0, uintptr(unsafe.Pointer(&size)), 0, family, class, 0)
		if status != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) || size < 4 || size > 16<<20 {
			return ""
		}
		buf := make([]byte, size)
		status, _, _ = proc.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0, family, class, 0)
		if status != 0 {
			return ""
		}
		total += binary.LittleEndian.Uint32(buf)
	}
	return strconv.FormatUint(uint64(total), 10)
}

func sample(ctx context.Context) (report, error) {
	r := report{before: windowsTicks()}
	if err := sampleInterval(ctx); err != nil {
		return r, err
	}
	r.after = windowsTicks()
	var memory struct {
		Length, Load                                                         uint32
		Total, Available, PageFile, FreePage, Virtual, FreeVirtual, Extended uint64
	}
	memory.Length = uint32(unsafe.Sizeof(memory))
	ok, _, err := memoryStatus.Call(uintptr(unsafe.Pointer(&memory)))
	if ok == 0 {
		return r, err
	}
	r.total, r.available = memory.Total>>20, memory.Available>>20
	drives, _ := windows.GetLogicalDrives()
	for i := 0; i < 26; i++ {
		if drives&(1<<i) == 0 {
			continue
		}
		name := string(rune('A'+i)) + ":"
		path, _ := windows.UTF16PtrFromString(name + `\`)
		if windows.GetDriveType(path) != windows.DRIVE_FIXED {
			continue
		}
		var total, free, available uint64
		if windows.GetDiskFreeSpaceEx(path, &available, &total, &free) == nil {
			r.disk(name, total, free)
		}
	}
	adapters, _ := net.Interfaces()
	for _, nic := range adapters {
		if nic.Flags&net.FlagLoopback != 0 {
			continue
		}
		row := windows.MibIfRow2{InterfaceIndex: uint32(nic.Index)}
		if windows.GetIfEntry2Ex(0, &row) == nil {
			r.adapter(nic.Name, row.InOctets, row.OutOctets)
		}
	}
	r.uptime = windows.DurationSinceBoot()
	v := windows.RtlGetVersion()
	r.kernel = fmt.Sprintf("%d.%d.%d", v.MajorVersion, v.MinorVersion, v.BuildNumber)
	r.osName = windowsProduct(regString(`SOFTWARE\Microsoft\Windows NT\CurrentVersion`, "ProductName"), v.BuildNumber)
	r.cpu = regString(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "ProcessorNameString")
	const bios = `HARDWARE\DESCRIPTION\System\BIOS`
	r.virt = virtualization(regString(bios, "SystemManufacturer") + " " + regString(bios, "SystemProductName"))
	r.procs = processes()
	r.tcp = connections("GetExtendedTcpTable", 5) // TCP_TABLE_OWNER_PID_ALL
	r.udp = connections("GetExtendedUdpTable", 1) // UDP_TABLE_OWNER_PID
	return r, nil
}
