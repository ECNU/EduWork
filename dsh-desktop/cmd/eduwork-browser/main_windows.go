// Thin Windows launcher for DSH_MEDIA_BROWSER when the desktop Host runs under
// Electron's built-in Node mode (ELECTRON_RUN_AS_NODE=1). It strips
// ELECTRON_RUN_AS_NODE while preserving inherited CRT/libuv pipe descriptors
// (STARTUPINFOW.lpReserved2) used by Playwright --remote-debugging-pipe and
// binding the browser process tree to a kill-on-close Job Object.
package main

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

type startupInfoW struct {
	Cb            uint32
	Reserved      *uint16
	Desktop       *uint16
	Title         *uint16
	X             uint32
	Y             uint32
	XSize         uint32
	YSize         uint32
	XCountChars   uint32
	YCountChars   uint32
	FillAttribute uint32
	Flags         uint32
	ShowWindow    uint16
	CbReserved2   uint16
	LpReserved2   *byte
	StdInput      windows.Handle
	StdOutput     windows.Handle
	StdError      windows.Handle
}

var (
	modKernel32         = windows.NewLazySystemDLL("kernel32.dll")
	procGetStartupInfoW = modKernel32.NewProc("GetStartupInfoW")
	procCreateProcessW  = modKernel32.NewProc("CreateProcessW")
)

func getStartupInfoW(si *startupInfoW) {
	_, _, _ = procGetStartupInfoW.Call(uintptr(unsafe.Pointer(si)))
}

func stripFirstArg(cmdLine string) string {
	i := 0
	for i < len(cmdLine) && (cmdLine[i] == ' ' || cmdLine[i] == '\t') {
		i++
	}
	if i >= len(cmdLine) {
		return ""
	}
	if cmdLine[i] == '"' {
		i++
		for i < len(cmdLine) && cmdLine[i] != '"' {
			i++
		}
		if i < len(cmdLine) {
			i++
		}
	} else {
		for i < len(cmdLine) && cmdLine[i] != ' ' && cmdLine[i] != '\t' {
			i++
		}
	}
	return cmdLine[i:]
}

func buildCommandLine(target, rawCmdLine string) string {
	tail := stripFirstArg(rawCmdLine)
	quoted := windows.EscapeArg(target)
	if tail == "" {
		return quoted
	}
	return quoted + tail
}

func filterEnvironment(environ []string) []string {
	filtered := make([]string, 0, len(environ))
	for _, entry := range environ {
		key := entry
		if idx := strings.IndexByte(entry, '='); idx > 0 {
			key = entry[:idx]
		} else if idx == 0 {
			// Keep Windows per-drive working directory entries (=C:=...).
			filtered = append(filtered, entry)
			continue
		}
		if strings.EqualFold(key, "ELECTRON_RUN_AS_NODE") {
			continue
		}
		filtered = append(filtered, entry)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		ki, _, _ := strings.Cut(filtered[i], "=")
		kj, _, _ := strings.Cut(filtered[j], "=")
		return strings.ToUpper(ki) < strings.ToUpper(kj)
	})
	return filtered
}

func encodeEnvBlock(environ []string) []uint16 {
	if len(environ) == 0 {
		return []uint16{0, 0}
	}
	var block []uint16
	for _, entry := range environ {
		block = append(block, utf16.Encode([]rune(entry))...)
		block = append(block, 0)
	}
	block = append(block, 0)
	return block
}

func resolveTarget(self string) (string, error) {
	target := filepath.Clean(filepath.Join(filepath.Dir(self), "..", "..", "EduWork-Electron.exe"))
	targetInfo, err := os.Stat(target)
	if err != nil {
		return "", err
	}
	selfInfo, err := os.Stat(self)
	if err != nil {
		return "", err
	}
	if os.SameFile(selfInfo, targetInfo) {
		return "", os.ErrInvalid
	}
	return target, nil
}

func main() {
	self, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	target, err := resolveTarget(self)
	if err != nil {
		os.Exit(1)
	}
	var ownSI startupInfoW
	ownSI.Cb = uint32(unsafe.Sizeof(ownSI))
	getStartupInfoW(&ownSI)

	childSI := startupInfoW{
		Cb:          uint32(unsafe.Sizeof(ownSI)),
		Flags:       ownSI.Flags,
		ShowWindow:  ownSI.ShowWindow,
		CbReserved2: ownSI.CbReserved2,
		LpReserved2: ownSI.LpReserved2,
		StdInput:    ownSI.StdInput,
		StdOutput:   ownSI.StdOutput,
		StdError:    ownSI.StdError,
	}

	rawCmdLine := windows.UTF16PtrToString(windows.GetCommandLine())
	cmdLinePtr, err := windows.UTF16PtrFromString(buildCommandLine(target, rawCmdLine))
	if err != nil {
		os.Exit(1)
	}
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		os.Exit(1)
	}
	envBlock := encodeEnvBlock(filterEnvironment(os.Environ()))

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		os.Exit(1)
	}
	defer windows.CloseHandle(job)
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	); err != nil {
		os.Exit(1)
	}

	var pi windows.ProcessInformation
	flags := uint32(windows.CREATE_UNICODE_ENVIRONMENT | windows.CREATE_SUSPENDED)
	r1, _, _ := procCreateProcessW.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(unsafe.Pointer(cmdLinePtr)),
		0,
		0,
		1, // bInheritHandles = TRUE so stdio and CRT fd 3/4 pipes pass through.
		uintptr(flags),
		uintptr(unsafe.Pointer(&envBlock[0])),
		0,
		uintptr(unsafe.Pointer(&childSI)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		os.Exit(1)
	}
	defer windows.CloseHandle(pi.Process)

	if err = windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		os.Exit(1)
	}
	if _, err = windows.ResumeThread(pi.Thread); err != nil {
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		os.Exit(1)
	}
	_ = windows.CloseHandle(pi.Thread)

	if _, err = windows.WaitForSingleObject(pi.Process, windows.INFINITE); err != nil {
		os.Exit(1)
	}
	var exitCode uint32
	if err = windows.GetExitCodeProcess(pi.Process, &exitCode); err != nil {
		os.Exit(1)
	}
	os.Exit(int(exitCode))
}
