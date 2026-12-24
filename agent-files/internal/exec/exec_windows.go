package exec

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

type process struct{ child, job windows.Handle }

func start(command string, stdout, stderr *os.File) (*process, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	p := &process{job: job}
	if err := p.launch(command, stdout, stderr); err != nil {
		if p.child != 0 {
			windows.CloseHandle(p.child)
		}
		p.close()
		return nil, err
	}
	return p, nil
}

func (p *process) launch(command string, stdout, stderr *os.File) error {
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(p.job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return err
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	shell, err := windows.UTF16PtrFromString(filepath.Join(system, "cmd.exe"))
	if err != nil {
		return err
	}
	text, variables := commandLine(command, environment())
	line, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return err
	}
	stdin, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	defer stdin.Close()
	// Explicit inheritance prevents other executors' locks or pipes from
	// being inherited while several channels are running in this process.
	handles := [3]windows.Handle{windows.Handle(stdin.Fd()), windows.Handle(stdout.Fd()), windows.Handle(stderr.Fd())}
	for _, h := range handles {
		if err = windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			return err
		}
	}
	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return err
	}
	defer attrs.Delete()
	if err = attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)); err != nil {
		return err
	}
	si := windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput, si.StdOutput, si.StdErr = handles[0], handles[1], handles[2]
	env := utf16.Encode([]rune(strings.Join(variables, "\x00") + "\x00\x00"))
	flags := uint32(windows.CREATE_SUSPENDED | windows.CREATE_NO_WINDOW | windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT)
	var pi windows.ProcessInformation
	if err := windows.CreateProcess(shell, line, nil, nil, true, flags, &env[0], nil, &si.StartupInfo, &pi); err != nil {
		return err
	}
	p.child = pi.Process
	defer windows.CloseHandle(pi.Thread)
	if err = windows.AssignProcessToJobObject(p.job, p.child); err == nil {
		_, err = windows.ResumeThread(pi.Thread)
	}
	if err != nil {
		stopErr := windows.TerminateProcess(p.child, 126)
		event, waitErr := windows.WaitForSingleObject(p.child, uint32(reapGrace/time.Millisecond))
		if waitErr != nil || event != windows.WAIT_OBJECT_0 {
			return errors.Join(ErrTerminationUnresolved, err, stopErr, waitErr)
		}
	}
	return err
}

// The waiter owns the process handle. Closing the kill-on-close job can
// therefore never invalidate a handle still inside WaitForSingleObject.
func (p *process) wait(stop <-chan struct{}) exit {
	defer windows.CloseHandle(p.child)
	for {
		event, err := windows.WaitForSingleObject(p.child, 100)
		if err != nil {
			return exit{err: errors.Join(ErrTerminationUnresolved, err)}
		}
		if event == windows.WAIT_OBJECT_0 {
			break
		}
		select {
		case <-stop:
			return exit{err: ErrTerminationUnresolved}
		default:
		}
	}
	var code uint32
	err := windows.GetExitCodeProcess(p.child, &code)
	return exit{int(code), err}
}

func (p *process) terminate() error {
	if err := windows.TerminateJobObject(p.job, 1); err != nil {
		return err
	}
	// TerminateJobObject is asynchronous. Wait for the grandchildren too.
	var accounting struct {
		User, Kernel, PeriodUser, PeriodKernel    int64
		PageFaults, Processes, Active, Terminated uint32
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if err := windows.QueryInformationJobObject(p.job, windows.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&accounting)), uint32(unsafe.Sizeof(accounting)), nil); err != nil {
			return err
		}
		if accounting.Active == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("process tree has not stopped")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Without its kill-on-close limit the job no longer takes along what the finished
// command left running, such as a program started with Start-Process.
func (p *process) release() {
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	windows.SetInformationJobObject(p.job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
}

func (p *process) close() {
	windows.CloseHandle(p.job)
}
