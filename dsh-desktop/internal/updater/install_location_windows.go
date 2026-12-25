//go:build windows

package updater

import (
	"crypto/sha1"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

type installedLocationStatus string

const (
	installedStatusNotInstalled installedLocationStatus = "not_installed"
	installedStatusFound        installedLocationStatus = "found"
	installedStatusNeedsUpdate  installedLocationStatus = "needs_update"
	installedStatusCorrupt      installedLocationStatus = "corrupt"
)

var errInstalledRegistrationCorrupt = errors.New("installed EduWork registration is inconsistent or incomplete")

// Matches app-builder-lib@26.17.0 NsisTarget.js ELECTRON_BUILDER_NS_UUID.
var electronBuilderNSUUID = [16]byte{
	0x50, 0xe0, 0x65, 0xbc,
	0x31, 0x34, 0x11, 0xe6,
	0x9b, 0xab, 0x38, 0xc9,
	0x86, 0x2b, 0xda, 0xf3,
}

type installedRegistration struct {
	privateKeyExists bool
	privateLocation  string
	uninstallExists  bool
	uninstallLoc     string
	uninstallString  string
	displayVersion   string
	formatErrors     []string
}

type installedLocationResult struct {
	Status             installedLocationStatus `json:"status"`
	Root               string                  `json:"root,omitempty"`
	Executable         string                  `json:"executable,omitempty"`
	Version            string                  `json:"version,omitempty"`
	DisplayVersion     string                  `json:"displayVersion,omitempty"`
	CandidateRoots     []string                `json:"candidateRoots,omitempty"`
	RegistryUnreadable bool                    `json:"registryUnreadable,omitempty"`
	Unverifiable       bool                    `json:"unverifiable,omitempty"`
	Error              string                  `json:"error,omitempty"`
}

type installedRegistryReader func(appGUID string) (installedRegistration, error)
type fixedDriveChecker func(root string) bool

func installedAppGUID(appID string) string {
	h := sha1.New()
	_, _ = h.Write(electronBuilderNSUUID[:])
	_, _ = h.Write([]byte(appID))
	sum := h.Sum(nil)
	sum[6] = (sum[6] & 0x0f) | 0x50 // RFC 4122 version 5
	sum[8] = (sum[8] & 0x3f) | 0x80 // RFC 4122 variant
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", sum[0:4], sum[4:6], sum[6:8], sum[8:10], sum[10:16])
}

func readRegSZValue(key registry.Key, name string) (value string, formatErr string, readErr error) {
	val, valType, err := key.GetStringValue(name)
	if err == nil {
		if valType != registry.SZ {
			return "", name + " is not REG_SZ", nil
		}
		return val, "", nil
	}
	if errors.Is(err, registry.ErrNotExist) {
		return "", "", nil
	}
	// ErrUnexpectedType means the value exists and is readable, just not a string type.
	if errors.Is(err, registry.ErrUnexpectedType) {
		return "", name + " is not REG_SZ", nil
	}
	return "", "", err
}

func readHKCUInstalledRegistration(appGUID string) (installedRegistration, error) {
	var reg installedRegistration
	const access = registry.QUERY_VALUE | registry.WOW64_64KEY

	privateKey, err := registry.OpenKey(registry.CURRENT_USER, `Software\`+appGUID, access)
	if err == nil {
		reg.privateKeyExists = true
		val, fmtErr, readErr := readRegSZValue(privateKey, "InstallLocation")
		privateKey.Close()
		if readErr != nil {
			return reg, readErr
		}
		if fmtErr != "" {
			reg.formatErrors = append(reg.formatErrors, "private "+fmtErr)
		} else {
			reg.privateLocation = val
		}
	} else if !errors.Is(err, registry.ErrNotExist) {
		return reg, err
	}

	uninstallKey, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall\`+appGUID, access)
	if err == nil {
		reg.uninstallExists = true
		defer uninstallKey.Close()
		if val, fmtErr, readErr := readRegSZValue(uninstallKey, "InstallLocation"); readErr != nil {
			return reg, readErr
		} else if fmtErr != "" {
			reg.formatErrors = append(reg.formatErrors, "uninstall "+fmtErr)
		} else {
			reg.uninstallLoc = val
		}
		if val, fmtErr, readErr := readRegSZValue(uninstallKey, "UninstallString"); readErr != nil {
			return reg, readErr
		} else if fmtErr != "" {
			reg.formatErrors = append(reg.formatErrors, "uninstall "+fmtErr)
		} else {
			reg.uninstallString = val
		}
		if val, fmtErr, readErr := readRegSZValue(uninstallKey, "DisplayVersion"); readErr != nil {
			return reg, readErr
		} else if fmtErr != "" {
			reg.formatErrors = append(reg.formatErrors, "uninstall "+fmtErr)
		} else {
			reg.displayVersion = val
		}
	} else if !errors.Is(err, registry.ErrNotExist) {
		return reg, err
	}
	return reg, nil
}

func normalizeInstallPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if len(cleaned) > 3 {
		cleaned = strings.TrimRight(cleaned, `\/`)
	}
	return cleaned
}

func isValidLocalCandidatePath(raw string) (string, bool) {
	norm := normalizeInstallPath(raw)
	if len(norm) <= 3 || strings.HasPrefix(norm, `\\`) || !filepath.IsAbs(norm) {
		return "", false
	}
	vol := filepath.VolumeName(norm)
	if len(vol) != 2 || vol[1] != ':' {
		return "", false
	}
	drive := vol[0]
	if !((drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z')) {
		return "", false
	}
	return norm, true
}

func collectSafeCandidateRoots(paths ...string) []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range paths {
		norm, ok := isValidLocalCandidatePath(raw)
		if !ok {
			continue
		}
		key := strings.ToLower(norm)
		if !seen[key] {
			seen[key] = true
			out = append(out, norm)
		}
	}
	return out
}

func isFixedLocalDrive(root string) bool {
	vol := filepath.VolumeName(root)
	if len(vol) != 2 || vol[1] != ':' {
		return false
	}
	driveRoot, err := windows.UTF16PtrFromString(vol + `\`)
	if err != nil {
		return false
	}
	return windows.GetDriveType(driveRoot) == windows.DRIVE_FIXED
}

func pathsOverlap(a, b string) bool {
	na := strings.ToLower(normalizeInstallPath(a))
	nb := strings.ToLower(normalizeInstallPath(b))
	if na == "" || nb == "" {
		return false
	}
	if na == nb {
		return true
	}
	return strings.HasPrefix(na, nb+`\`) || strings.HasPrefix(nb, na+`\`)
}

// assertNoReparseAncestors walks every existing path component from the drive root
// down to target and rejects any Win32 FILE_ATTRIBUTE_REPARSE_POINT (junctions,
// mount points, symlinks, cloud/appexec links) or unreadable ancestor.
// When requireTargetExist is false, non-existent trailing components are allowed
// while all existing ancestors must still be clean regular directories.
func assertNoReparseAncestors(target string, requireTargetExist bool) error {
	norm, ok := isValidLocalCandidatePath(target)
	if !ok {
		return errors.New("path is not a valid local directory below drive root")
	}
	vol := filepath.VolumeName(norm)
	rest := strings.TrimPrefix(norm, vol+`\`)
	parts := strings.Split(rest, `\`)
	current := vol + `\`
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			return errors.New("path contains invalid traversal segment")
		}
		if i == 0 {
			current = vol + `\` + part
		} else {
			current = current + `\` + part
		}
		ptr, err := windows.UTF16PtrFromString(current)
		if err != nil {
			return err
		}
		attrs, err := windows.GetFileAttributes(ptr)
		if err != nil {
			if !requireTargetExist && (errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)) {
				return nil
			}
			return fmt.Errorf("cannot inspect path component %q: %w", current, err)
		}
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return fmt.Errorf("path component %q is a Windows reparse point", current)
		}
		isLast := i == len(parts)-1
		if !isLast && attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return fmt.Errorf("ancestor path component %q is not a directory", current)
		}
	}
	return nil
}

func isProtectedOrConflictingRoot(root, local, distribution string) error {
	norm, ok := isValidLocalCandidatePath(root)
	if !ok {
		return errors.New("installed EduWork root must be a local directory below drive root")
	}
	// Reject exact matches with well-known Windows profile/data roots.
	for _, envName := range []string{"LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramData"} {
		val := normalizeInstallPath(os.Getenv(envName))
		if val != "" && strings.EqualFold(norm, val) {
			return fmt.Errorf("installed EduWork root cannot be protected directory %s", envName)
		}
	}
	// Reject any overlap with Windows system or Program Files trees (aligning with upstream DSH path.nsh).
	for _, sysEnv := range []string{"WINDIR", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)"} {
		val := normalizeInstallPath(os.Getenv(sysEnv))
		if val != "" && pathsOverlap(norm, val) {
			return fmt.Errorf("installed EduWork root cannot overlap protected directory %s", sysEnv)
		}
	}
	if local != "" {
		// Reject overlap with personal data / migration space (%LOCALAPPDATA%\EduWork).
		dataSpace := filepath.Join(local, "EduWork")
		if pathsOverlap(norm, dataSpace) {
			return errors.New("installed EduWork root cannot overlap personal data directory")
		}
		// Reject overlap with any EduWork updater cache (%LOCALAPPDATA%\eduwork-installer-*-updater).
		localPrefix := strings.ToLower(normalizeInstallPath(local) + `\`)
		lowerNorm := strings.ToLower(norm)
		if strings.HasPrefix(lowerNorm, localPrefix) {
			firstLocalSeg, _, _ := strings.Cut(lowerNorm[len(localPrefix):], `\`)
			if strings.HasPrefix(firstLocalSeg, "eduwork-installer-") && strings.HasSuffix(firstLocalSeg, "-updater") {
				return errors.New("installed EduWork root cannot overlap an updater cache directory")
			}
		}
		// Reject shared %LOCALAPPDATA%\Programs and %LOCALAPPDATA%\Programs\EduWork parents,
		// as well as default directories belonging to another EduWork distribution.
		localPrograms := normalizeInstallPath(filepath.Join(local, "Programs"))
		if strings.EqualFold(norm, localPrograms) {
			return errors.New("installed EduWork root cannot be shared Programs parent directory")
		}
		programsRoot := normalizeInstallPath(filepath.Join(local, "Programs", "EduWork"))
		if strings.EqualFold(norm, programsRoot) {
			return errors.New("installed EduWork root cannot be shared Programs\\EduWork parent")
		}
		prefix := strings.ToLower(programsRoot + `\`)
		if strings.HasPrefix(lowerNorm, prefix) {
			rest := lowerNorm[len(prefix):]
			firstSeg, _, _ := strings.Cut(rest, `\`)
			if firstSeg != "" && !strings.EqualFold(firstSeg, distribution) {
				return errors.New("installed EduWork root overlaps another EduWork distribution directory")
			}
		}
	}
	return nil
}

func knownPortableSourceRoots(local, distribution string) []string {
	if local == "" {
		return nil
	}
	var roots []string
	var intent migrationIntent
	intentPath := filepath.Join(local, "EduWork", distribution+".portable-migration.json")
	if err := readMigrationJSON(intentPath, &intent); err == nil && strings.TrimSpace(intent.SourceRoot) != "" {
		if norm, ok := isValidLocalCandidatePath(intent.SourceRoot); ok {
			roots = append(roots, norm)
		}
	}
	var receipt struct {
		SchemaVersion int    `json:"schemaVersion"`
		Distribution  string `json:"distribution"`
		SourceRoot    string `json:"sourceRoot"`
	}
	receiptPath := filepath.Join(local, "EduWork", distribution, ".eduwork-migration.json")
	if err := readMigrationJSON(receiptPath, &receipt); err == nil && strings.TrimSpace(receipt.SourceRoot) != "" {
		if norm, ok := isValidLocalCandidatePath(receipt.SourceRoot); ok {
			roots = append(roots, norm)
		}
	}
	return roots
}

// ancestorContainsEduWorkInstall rejects nesting a new installation directory inside
// any existing EduWork installation (public, school, or portable) on any drive.
func ancestorContainsEduWorkInstall(normTarget string) bool {
	cur := filepath.Dir(normTarget)
	for len(cur) > 3 {
		marker := filepath.Join(cur, "resources", "app", "eduwork.desktop.json")
		if info, err := os.Lstat(marker); err == nil && info.Mode().IsRegular() {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return false
}

func validateCustomTarget(local, distribution, target, initialMode, previousRoot string, loc installedLocationResult, fixedDrive fixedDriveChecker) error {
	normTarget, ok := isValidLocalCandidatePath(target)
	if !ok {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory must be a valid local path below drive root")}
	}
	if len(normTarget) > 180 {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory path exceeds 180 characters")}
	}
	if !fixedDrive(normTarget) {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory must be on a local fixed drive")}
	}
	if err := isProtectedOrConflictingRoot(normTarget, local, distribution); err != nil {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: err}
	}
	if err := assertNoReparseAncestors(normTarget, false); err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return &InspectExitError{Code: InspectExitPathWritable, Err: err}
		}
		return &InspectExitError{Code: InspectExitPathInvalid, Err: err}
	}

	normPrev := normalizeInstallPath(previousRoot)
	switch initialMode {
	case "registered":
		if loc.Status != installedStatusFound {
			msg := loc.Error
			if msg == "" {
				msg = "expected verified registered installation"
			}
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New(msg)}
		}
		if normPrev != "" && !strings.EqualFold(normPrev, loc.Root) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("registered installation changed since installer started")}
		}
		normPrev = loc.Root
		// Exact same registered directory is an in-place upgrade, always valid once active install is verified.
		if strings.EqualFold(normTarget, normPrev) {
			return nil
		}
		// Relocation target must not nest inside or enclose the old installation root.
		if pathsOverlap(normTarget, normPrev) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("new installation directory cannot overlap the current installation directory")}
		}
	case "fresh":
		if loc.Status != installedStatusNotInstalled {
			msg := loc.Error
			if msg == "" {
				msg = "expected unregistered fresh installation state"
			}
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New(msg)}
		}
	default:
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("initial-mode must be fresh or registered")}
	}

	for _, portableRoot := range knownPortableSourceRoots(local, distribution) {
		if pathsOverlap(normTarget, portableRoot) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("installation directory cannot overlap a portable EduWork directory")}
		}
	}
	if ancestorContainsEduWorkInstall(normTarget) {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("installation directory cannot be nested inside another EduWork installation")}
	}

	info, statErr := os.Lstat(normTarget)
	if statErr == nil {
		if !info.IsDir() {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target path already exists and is not a directory")}
		}
		entries, readErr := os.ReadDir(normTarget)
		if readErr != nil {
			if errors.Is(readErr, os.ErrPermission) || errors.Is(readErr, windows.ERROR_ACCESS_DENIED) {
				return &InspectExitError{Code: InspectExitPathWritable, Err: fmt.Errorf("cannot enumerate target directory: %w", readErr)}
			}
			return &InspectExitError{Code: InspectExitPathInvalid, Err: fmt.Errorf("cannot inspect target directory: %w", readErr)}
		}
		if len(entries) > 0 {
			return &InspectExitError{Code: InspectExitPathOwnership, Err: errors.New("target directory is not empty")}
		}
		return nil
	}
	if errors.Is(statErr, os.ErrNotExist) {
		return nil
	}
	if errors.Is(statErr, os.ErrPermission) || errors.Is(statErr, windows.ERROR_ACCESS_DENIED) {
		return &InspectExitError{Code: InspectExitPathWritable, Err: fmt.Errorf("cannot access target directory: %w", statErr)}
	}
	return &InspectExitError{Code: InspectExitPathInvalid, Err: fmt.Errorf("cannot inspect target directory: %w", statErr)}
}

type runningProcessEntry struct {
	pid        uint32
	exeName    string
	fullPath   string
	pathErr    error
}

type processEnumerator func() ([]runningProcessEntry, error)

func enumerateWindowsProcesses() ([]runningProcessEntry, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(snapshot)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return nil, err
	}

	selfPID := uint32(os.Getpid())
	var out []runningProcessEntry
	for {
		pid := entry.ProcessID
		exeName := windows.UTF16ToString(entry.ExeFile[:])
		if pid != 0 && pid != selfPID {
			item := runningProcessEntry{pid: pid, exeName: exeName}
			h, openErr := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
			if openErr != nil {
				item.pathErr = openErr
			} else {
				buf := make([]uint16, 1024)
				size := uint32(len(buf))
				qErr := windows.QueryFullProcessImageName(h, 0, &buf[0], &size)
				_ = windows.CloseHandle(h)
				if qErr != nil {
					item.pathErr = qErr
				} else {
					item.fullPath = normalizeInstallPath(windows.UTF16ToString(buf[:size]))
				}
			}
			out = append(out, item)
		}
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				break
			}
			return nil, err
		}
	}
	return out, nil
}

func pathIsInsideRoot(candidatePath, root string) bool {
	nc := strings.ToLower(normalizeInstallPath(candidatePath))
	nr := strings.ToLower(normalizeInstallPath(root))
	if nc == "" || nr == "" {
		return false
	}
	return strings.HasPrefix(nc, nr+`\`)
}

// checkRelocationProcessesWithEnum guards against old silent uninstallers force-killing
// running processes from the old root, new target, or other EduWork-Electron.exe instances
// (such as another distribution or portable copy) when fallback name matching runs.
func checkRelocationProcessesWithEnum(previousRoot, target string, enum processEnumerator) error {
	processes, err := enum()
	if err != nil {
		return &InspectExitError{Code: InspectExitRelocationConflict, Err: fmt.Errorf("cannot inspect running processes before relocation: %w", err)}
	}
	hasConflict := false
	for _, proc := range processes {
		if proc.fullPath != "" {
			if pathIsInsideRoot(proc.fullPath, previousRoot) || pathIsInsideRoot(proc.fullPath, target) {
				return &InspectExitError{Code: InspectExitAppRunning, Err: fmt.Errorf("process %q (pid %d) is running inside the installation directory", proc.exeName, proc.pid)}
			}
		}
		if strings.EqualFold(proc.exeName, "EduWork-Electron.exe") {
			hasConflict = true
		}
	}
	if hasConflict {
		return &InspectExitError{Code: InspectExitRelocationConflict, Err: errors.New("another EduWork-Electron.exe process is running and could be interrupted while removing the previous installation")}
	}
	return nil
}

func checkPostOldUninstallWithDeps(local, distribution, previousRoot string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	normPrev, ok := isValidLocalCandidatePath(previousRoot)
	if !ok {
		return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("previous installation directory is invalid")}
	}
	oldExe := filepath.Join(normPrev, "EduWork-Electron.exe")
	_, exeErr := os.Lstat(oldExe)
	if errors.Is(exeErr, os.ErrNotExist) {
		return nil
	}
	// Old executable still exists (or could not be lstat'd); determine whether old installation is still intact.
	loc := resolveInstalledLocationWithDeps(local, distribution, reader, fixedDrive)
	if loc.Status == installedStatusFound && strings.EqualFold(loc.Root, normPrev) {
		return &InspectExitError{Code: InspectExitOldInstallStillAlive, Err: errors.New("previous installation is still intact")}
	}
	return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("previous installation is in a partial state after uninstallation")}
}

func getSingleHardLinkRegularFile(path string) bool {
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(ptr)
	if err != nil {
		return false
	}
	if attrs&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return false
	}
	h, err := windows.CreateFile(ptr, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return false
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return false
	}
	return info.NumberOfLinks == 1
}

// refreshShortcutsInDir updates existing single-link regular .lnk files in dir whose
// target points to <previousRoot>\EduWork-Electron.exe so they point to <target>\EduWork-Electron.exe.
// It never creates new shortcuts.
func refreshShortcutsInDir(dir, previousRoot, target string) (int, error) {
	normPrev, okPrev := isValidLocalCandidatePath(previousRoot)
	normTarget, okTarget := isValidLocalCandidatePath(target)
	if !okPrev || !okTarget || strings.EqualFold(normPrev, normTarget) {
		return 0, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	oldExe := normalizeInstallPath(filepath.Join(normPrev, "EduWork-Electron.exe"))
	newExe := normalizeInstallPath(filepath.Join(normTarget, "EduWork-Electron.exe"))

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil {
		// S_FALSE (1) or RPC_E_CHANGED_MODE can happen if COM is already initialized on the thread.
		var oleErr *ole.OleError
		if !errors.As(err, &oleErr) || (oleErr.Code() != 1 && oleErr.Code() != 0x80010106) {
			return 0, err
		}
	} else {
		defer ole.CoUninitialize()
	}

	unknown, err := oleutil.CreateObject("WScript.Shell")
	if err != nil {
		return 0, err
	}
	defer unknown.Release()
	shell, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return 0, err
	}
	defer shell.Release()

	updated := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".lnk") {
			continue
		}
		lnkPath := filepath.Join(dir, entry.Name())
		if !getSingleHardLinkRegularFile(lnkPath) {
			continue
		}
		res, err := oleutil.CallMethod(shell, "CreateShortcut", lnkPath)
		if err != nil {
			continue
		}
		shortcut := res.ToIDispatch()
		if shortcut == nil {
			continue
		}
		func() {
			defer shortcut.Release()
			tp, err := oleutil.GetProperty(shortcut, "TargetPath")
			if err != nil {
				return
			}
			currentTarget := normalizeInstallPath(tp.ToString())
			if !strings.EqualFold(currentTarget, oldExe) {
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "TargetPath", newExe); err != nil {
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "WorkingDirectory", normTarget); err != nil {
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "IconLocation", newExe+",0"); err != nil {
				return
			}
			if _, err := oleutil.CallMethod(shortcut, "Save"); err != nil {
				return
			}
			updated++
		}()
	}
	return updated, nil
}

func refreshRelocatedDesktopShortcuts(previousRoot, target string) error {
	desktopDir, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0)
	if err != nil || !filepath.IsAbs(desktopDir) {
		return nil
	}
	_, _ = refreshShortcutsInDir(desktopDir, previousRoot, target)
	return nil
}

func parseUninstallString(uninstallString string) (exe string, perUserOnly bool) {
	s := strings.TrimSpace(uninstallString)
	if s == "" {
		return "", false
	}
	var rest string
	if strings.HasPrefix(s, `"`) {
		end := strings.Index(s[1:], `"`)
		if end <= 0 {
			return "", false
		}
		exe = normalizeInstallPath(s[1 : 1+end])
		rest = s[2+end:]
	} else if idx := strings.IndexAny(s, " \t"); idx > 0 {
		exe = normalizeInstallPath(s[:idx])
		rest = s[idx:]
	} else {
		exe = normalizeInstallPath(s)
	}
	hasCurrentUser := false
	for _, field := range strings.Fields(rest) {
		if strings.EqualFold(field, "/currentuser") {
			hasCurrentUser = true
		} else if strings.EqualFold(field, "/allusers") {
			return "", false
		}
	}
	return exe, hasCurrentUser
}

func verifyInstalledRootPayload(root, local, distribution string, fixedDrive fixedDriveChecker) (migrationIdentity, string, error) {
	var installed migrationIdentity
	if err := isProtectedOrConflictingRoot(root, local, distribution); err != nil {
		return installed, "", err
	}
	if !fixedDrive(root) {
		return installed, "", errors.New("installed EduWork root is not on a fixed local drive")
	}
	if err := assertNoReparseAncestors(root, true); err != nil {
		return installed, "", err
	}
	if err := requireMigrationPath(root); err != nil {
		return installed, "", fmt.Errorf("installed EduWork directory is unavailable: %w", err)
	}
	rootInfo, err := os.Lstat(root)
	if err != nil || !rootInfo.IsDir() {
		return installed, "", errors.New("installed EduWork root is not a regular directory")
	}
	if err := readMigrationJSON(filepath.Join(root, "resources", "app", "eduwork.desktop.json"), &installed); err != nil {
		return installed, "", fmt.Errorf("installed EduWork metadata is missing or invalid: %w", err)
	}
	expectedAppID := "org.eduwork." + distribution + ".electron"
	if installed.SchemaVersion != 1 || installed.Shell != "electron" || installed.DataLayout != "installed" || installed.Distribution != distribution || installed.AppID != expectedAppID {
		return installed, "", errors.New("installed EduWork identity does not match the expected installed edition")
	}
	if strings.TrimSpace(installed.ProductVersion) == "" {
		return installed, "", errors.New("installed EduWork metadata is missing productVersion")
	}
	if _, err := CompareVersions(installed.ProductVersion, installed.ProductVersion); err != nil {
		return installed, "", fmt.Errorf("installed EduWork productVersion is invalid: %w", err)
	}
	executable := filepath.Join(root, "EduWork-Electron.exe")
	if err := assertNoReparseAncestors(executable, true); err != nil {
		return installed, "", err
	}
	if err := requireMigrationPath(executable); err != nil {
		return installed, "", err
	}
	info, err := os.Lstat(executable)
	if err != nil || !info.Mode().IsRegular() {
		return installed, "", errors.New("installed EduWork executable is missing or invalid")
	}
	uninstaller := filepath.Join(root, "Uninstall EduWork-Electron.exe")
	if err := assertNoReparseAncestors(uninstaller, true); err != nil {
		return installed, "", err
	}
	if err := requireMigrationPath(uninstaller); err != nil {
		return installed, "", fmt.Errorf("installed EduWork uninstaller is unavailable: %w", err)
	}
	unInfo, err := os.Lstat(uninstaller)
	if err != nil || !unInfo.Mode().IsRegular() {
		return installed, "", errors.New("installed EduWork uninstaller is missing or invalid")
	}
	return installed, executable, nil
}

func resolveInstalledLocationWithDeps(local, distribution string, reader installedRegistryReader, fixedDrive fixedDriveChecker) installedLocationResult {
	appID := "org.eduwork." + distribution + ".electron"
	guid := installedAppGUID(appID)
	reg, err := reader(guid)
	if err != nil {
		return installedLocationResult{
			Status:             installedStatusCorrupt,
			RegistryUnreadable: true,
			Unverifiable:       true,
			Error:              fmt.Sprintf("failed to read EduWork installation registration: %v", err),
		}
	}

	privateLoc := normalizeInstallPath(reg.privateLocation)
	uninstallLoc := normalizeInstallPath(reg.uninstallLoc)
	candidates := collectSafeCandidateRoots(privateLoc, uninstallLoc)

	if !reg.privateKeyExists && !reg.uninstallExists {
		defaultRoot := filepath.Join(local, "Programs", "EduWork", distribution)
		if !fixedDrive(defaultRoot) {
			return installedLocationResult{
				Status:       installedStatusCorrupt,
				Unverifiable: true,
				Error:        "default EduWork directory is not on a fixed local drive",
			}
		}
		if ancErr := assertNoReparseAncestors(defaultRoot, false); ancErr != nil {
			return installedLocationResult{
				Status:       installedStatusCorrupt,
				Unverifiable: true,
				Error:        fmt.Sprintf("default EduWork directory has unsafe or unreadable ancestor: %v", ancErr),
			}
		}
		entries, readErr := os.ReadDir(defaultRoot)
		if readErr == nil {
			if len(entries) > 0 {
				return installedLocationResult{
					Status:         installedStatusCorrupt,
					Root:           defaultRoot,
					CandidateRoots: collectSafeCandidateRoots(defaultRoot),
					Error:          "found files at the default EduWork directory without registry registration; repair or clean up first",
				}
			}
			return installedLocationResult{Status: installedStatusNotInstalled}
		}
		if errors.Is(readErr, os.ErrNotExist) {
			return installedLocationResult{Status: installedStatusNotInstalled}
		}
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			Root:           defaultRoot,
			CandidateRoots: collectSafeCandidateRoots(defaultRoot),
			Unverifiable:   true,
			Error:          fmt.Sprintf("cannot inspect default EduWork directory: %v", readErr),
		}
	}

	if len(reg.formatErrors) > 0 {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          "EduWork registration has invalid value types: " + strings.Join(reg.formatErrors, "; "),
		}
	}

	// Both keys and values must exist and agree when registered.
	if !reg.privateKeyExists || privateLoc == "" {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          "EduWork installation registration is missing private InstallLocation; repair or reinstall first",
		}
	}
	if !reg.uninstallExists || uninstallLoc == "" {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          "EduWork uninstall registration is missing InstallLocation; repair or reinstall first",
		}
	}
	if !strings.EqualFold(privateLoc, uninstallLoc) {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          "EduWork installation and uninstall registry locations do not match; repair or reinstall first",
		}
	}
	expectedUninstaller := normalizeInstallPath(filepath.Join(privateLoc, "Uninstall EduWork-Electron.exe"))
	actualUninstaller, perUserOnly := parseUninstallString(reg.uninstallString)
	if actualUninstaller == "" || !strings.EqualFold(actualUninstaller, expectedUninstaller) || !perUserOnly {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          "EduWork UninstallString is missing, not per-user, or points to a different executable; repair or reinstall first",
		}
	}

	installed, executable, verifyErr := verifyInstalledRootPayload(privateLoc, local, distribution, fixedDrive)
	if verifyErr != nil {
		return installedLocationResult{
			Status:         installedStatusCorrupt,
			CandidateRoots: candidates,
			Error:          verifyErr.Error(),
		}
	}
	return installedLocationResult{
		Status:         installedStatusFound,
		Root:           privateLoc,
		Executable:     executable,
		Version:        installed.ProductVersion,
		DisplayVersion: strings.TrimSpace(reg.displayVersion),
		CandidateRoots: candidates,
	}
}

func resolveInstalledLocation(local, distribution string, reader installedRegistryReader) installedLocationResult {
	return resolveInstalledLocationWithDeps(local, distribution, reader, isFixedLocalDrive)
}

func resolveInstalledMigrationWithReader(local, distribution, minimum string, reader installedRegistryReader) (installedLocationResult, error) {
	loc := resolveInstalledLocation(local, distribution, reader)
	switch loc.Status {
	case installedStatusNotInstalled:
		return loc, os.ErrNotExist
	case installedStatusCorrupt:
		return loc, fmt.Errorf("%w: %s", errInstalledRegistrationCorrupt, loc.Error)
	case installedStatusFound:
		if minimum == "" {
			return loc, nil
		}
		comparison, err := CompareVersions(loc.Version, minimum)
		if err != nil {
			loc.Status = installedStatusCorrupt
			loc.Error = fmt.Sprintf("invalid version comparison: %v", err)
			return loc, fmt.Errorf("%w: %s", errInstalledRegistrationCorrupt, loc.Error)
		}
		if comparison < 0 {
			loc.Status = installedStatusNeedsUpdate
			return loc, errors.New("installed EduWork does not meet the migration version")
		}
		return loc, nil
	default:
		loc.Status = installedStatusCorrupt
		return loc, errInstalledRegistrationCorrupt
	}
}

func writeLocateResult(result installedLocationResult) error {
	encoded, err := json.Marshal(result)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(os.Stdout, string(encoded))
	return err
}

// RunInspectInstall provides a single authoritative Windows installation-location
// verifier shared by NSIS (installer & uninstaller, receiving native UTF-16LE argv
// via CreateProcessW) and Electron (installed-self).
func RunInspectInstall(args []string) error {
	options := flag.NewFlagSet("inspect-install", flag.ContinueOnError)
	mode := options.String("mode", "", "")
	distribution := options.String("distribution", "", "")
	target := options.String("target", "", "")
	initialMode := options.String("initial-mode", "", "")
	previousRoot := options.String("previous-root", "", "")
	expectedVersion := options.String("expected-version", "", "")
	if err := options.Parse(args); err != nil {
		return err
	}
	if options.NArg() != 0 || !migrationDistribution.MatchString(*distribution) {
		return errors.New("invalid inspect-install arguments")
	}
	local := os.Getenv("LOCALAPPDATA")
	if !filepath.IsAbs(local) {
		return errors.New("LOCALAPPDATA is unavailable")
	}
	return runInspectInstallWithAllDeps(*mode, local, *distribution, *target, *initialMode, *previousRoot, *expectedVersion, readHKCUInstalledRegistration, isFixedLocalDrive, enumerateWindowsProcesses)
}

func runInspectInstallWithDeps(mode, local, distribution, target, initialMode, expectedVersion string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	return runInspectInstallWithAllDeps(mode, local, distribution, target, initialMode, "", expectedVersion, reader, fixedDrive, enumerateWindowsProcesses)
}

func runInspectInstallWithAllDeps(mode, local, distribution, target, initialMode, previousRoot, expectedVersion string, reader installedRegistryReader, fixedDrive fixedDriveChecker, procEnum processEnumerator) error {
	switch mode {
	case "check-relocation-processes":
		if normalizeInstallPath(previousRoot) == "" || normalizeInstallPath(target) == "" {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("previous-root and target are required")}
		}
		return checkRelocationProcessesWithEnum(previousRoot, target, procEnum)
	case "verify-payload":
		normTarget := normalizeInstallPath(target)
		if normTarget == "" || strings.TrimSpace(expectedVersion) == "" {
			return errors.New("target directory and expected-version are required")
		}
		installed, _, err := verifyInstalledRootPayload(normTarget, local, distribution, fixedDrive)
		if err != nil {
			return err
		}
		if installed.ProductVersion != expectedVersion {
			return fmt.Errorf("staged metadata version %q does not match expected %q", installed.ProductVersion, expectedVersion)
		}
		return nil
	case "post-old-uninstall":
		return checkPostOldUninstallWithDeps(local, distribution, previousRoot, reader, fixedDrive)
	case "refresh-relocated-shortcuts":
		return refreshRelocatedDesktopShortcuts(previousRoot, target)
	}

	loc := resolveInstalledLocationWithDeps(local, distribution, reader, fixedDrive)
	normTarget := normalizeInstallPath(target)
	defaultRoot := normalizeInstallPath(filepath.Join(local, "Programs", "EduWork", distribution))

	switch mode {
	case "installer-init":
		if normTarget == "" {
			return errors.New("target directory is required")
		}
		switch initialMode {
		case "fresh":
			if loc.Status != installedStatusNotInstalled {
				if loc.Error != "" {
					return errors.New(loc.Error)
				}
				return errors.New("expected unregistered fresh installation state")
			}
			if !strings.EqualFold(normTarget, defaultRoot) {
				return errors.New("fresh installation target does not match default directory")
			}
			return nil
		case "registered":
			if loc.Status != installedStatusFound {
				if loc.Error != "" {
					return errors.New(loc.Error)
				}
				return errors.New("expected verified registered installation")
			}
			if !strings.EqualFold(normTarget, loc.Root) {
				return errors.New("installation target does not match the active registered directory")
			}
			return nil
		default:
			return errors.New("initial-mode must be fresh or registered")
		}
	case "validate-target":
		return validateCustomTarget(local, distribution, target, initialMode, previousRoot, loc, fixedDrive)
	case "installer-pre-promote":
		if normTarget == "" {
			return errors.New("target directory is required")
		}
		switch initialMode {
		case "fresh":
			return validateCustomTarget(local, distribution, target, "fresh", "", loc, fixedDrive)
		case "registered":
			if loc.Status != installedStatusFound {
				if loc.Error != "" {
					return errors.New(loc.Error)
				}
				return errors.New("expected verified registered installation")
			}
			if !strings.EqualFold(normTarget, loc.Root) {
				return errors.New("installation target does not match the active registered directory")
			}
			return nil
		default:
			return errors.New("initial-mode must be fresh or registered")
		}
	case "installer-pre-relocate":
		normPrev := normalizeInstallPath(previousRoot)
		if normPrev == "" || normTarget == "" {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("previous-root and target are required for relocation")}
		}
		if strings.EqualFold(normPrev, normTarget) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("relocation target must differ from previous root")}
		}
		if err := validateCustomTarget(local, distribution, target, "registered", normPrev, loc, fixedDrive); err != nil {
			return err
		}
		return checkRelocationProcessesWithEnum(normPrev, normTarget, procEnum)
	case "verify-registration":
		if normTarget == "" || strings.TrimSpace(expectedVersion) == "" {
			return errors.New("target directory and expected-version are required")
		}
		if loc.Status != installedStatusFound {
			if loc.Error != "" {
				return errors.New(loc.Error)
			}
			return errors.New("no verified EduWork installation matches this directory")
		}
		if !strings.EqualFold(normTarget, loc.Root) {
			return errors.New("target directory does not match the active registered EduWork installation")
		}
		if loc.Version != expectedVersion {
			return fmt.Errorf("installed metadata version %q does not match expected %q", loc.Version, expectedVersion)
		}
		if loc.DisplayVersion == "" || loc.DisplayVersion != expectedVersion {
			return fmt.Errorf("uninstall DisplayVersion %q does not match expected %q", loc.DisplayVersion, expectedVersion)
		}
		return nil
	case "uninstaller", "installed-self":
		if normTarget == "" {
			return errors.New("target directory is required")
		}
		if loc.Status != installedStatusFound {
			if loc.Error != "" {
				return errors.New(loc.Error)
			}
			return errors.New("no verified EduWork installation matches this directory")
		}
		if !strings.EqualFold(normTarget, loc.Root) {
			return errors.New("target directory does not match the active registered EduWork installation")
		}
		if mode == "installed-self" {
			return writeLocateResult(loc)
		}
		return nil
	default:
		return errors.New("unsupported inspect-install mode")
	}
}
