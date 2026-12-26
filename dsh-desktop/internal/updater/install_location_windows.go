//go:build windows

package updater

import (
	"crypto/sha1"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf16"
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

func utf16Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// canonicalizeTargetPath resolves the nearest existing ancestor via EvalSymlinks
// (normalizing 8.3 short names like PROGRA~1 on NTFS) and re-joins trailing components.
func canonicalizeTargetPath(normTarget string) (string, error) {
	cur := normTarget
	var tail []string
	for {
		_, err := os.Lstat(cur)
		if err == nil {
			realAncestor, evalErr := filepath.EvalSymlinks(cur)
			if evalErr != nil {
				return "", evalErr
			}
			out := normalizeInstallPath(realAncestor)
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return normalizeInstallPath(out), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return normTarget, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func readPortableJSONWithLimit(path string, limit int64, result any) (bool, error) {
	if _, err := os.Lstat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return true, err
	}
	if err := requireMigrationPath(path); err != nil {
		return true, err
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return true, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return true, err
	}
	if int64(len(data)) > limit {
		return true, errors.New("portable migration metadata exceeds size limit")
	}
	if err := json.Unmarshal(data, result); err != nil {
		return true, err
	}
	return true, nil
}

func knownPortableSourceRoots(local, distribution string) ([]string, error) {
	if local == "" {
		return nil, nil
	}
	var roots []string
	var intent migrationIntent
	intentPath := filepath.Join(local, "EduWork", distribution+".portable-migration.json")
	if exists, err := readPortableJSONWithLimit(intentPath, 8<<10, &intent); err != nil {
		return nil, fmt.Errorf("cannot verify portable migration intent: %w", err)
	} else if exists && strings.TrimSpace(intent.SourceRoot) != "" {
		if norm, ok := isValidLocalCandidatePath(intent.SourceRoot); ok {
			if canon, cErr := canonicalizeTargetPath(norm); cErr == nil {
				roots = append(roots, canon)
			} else {
				roots = append(roots, norm)
			}
		}
	}
	var receipt struct {
		SchemaVersion int    `json:"schemaVersion"`
		Distribution  string `json:"distribution"`
		SourceRoot    string `json:"sourceRoot"`
	}
	receiptPath := filepath.Join(local, "EduWork", distribution, ".eduwork-migration.json")
	// portable-import.mjs allows up to 256 KiB inline receipts.
	if exists, err := readPortableJSONWithLimit(receiptPath, 256<<10, &receipt); err != nil {
		return nil, fmt.Errorf("cannot verify portable migration receipt: %w", err)
	} else if exists && strings.TrimSpace(receipt.SourceRoot) != "" {
		if norm, ok := isValidLocalCandidatePath(receipt.SourceRoot); ok {
			if canon, cErr := canonicalizeTargetPath(norm); cErr == nil {
				roots = append(roots, canon)
			} else {
				roots = append(roots, norm)
			}
		}
	}
	return roots, nil
}

func knownOtherDistributionRoots(distribution string, reader installedRegistryReader) ([]string, error) {
	siblings := []string{"eduwork", "eduwork-chatecnu"}
	var out []string
	for _, dist := range siblings {
		if strings.EqualFold(dist, distribution) {
			continue
		}
		guid := installedAppGUID("org.eduwork." + dist + ".electron")
		reg, err := reader(guid)
		if err != nil {
			return nil, fmt.Errorf("cannot inspect sibling distribution %s registration: %w", dist, err)
		}
		for _, raw := range []string{reg.privateLocation, reg.uninstallLoc} {
			if norm, ok := isValidLocalCandidatePath(raw); ok {
				if canon, cErr := canonicalizeTargetPath(norm); cErr == nil {
					out = append(out, canon)
				} else {
					out = append(out, norm)
				}
			}
		}
	}
	return out, nil
}

// ancestorContainsEduWorkInstall rejects nesting a new installation directory inside
// any existing EduWork installation (public, school, or portable) on any drive, failing
// closed if an existing ancestor cannot be inspected.
func ancestorContainsEduWorkInstall(normTarget string) (bool, error) {
	cur := filepath.Dir(normTarget)
	for len(cur) > 3 {
		marker := filepath.Join(cur, "resources", "app", "eduwork.desktop.json")
		info, err := os.Lstat(marker)
		if err == nil {
			if info.Mode().IsRegular() {
				return true, nil
			}
			return true, errors.New("unexpected non-regular EduWork metadata marker in ancestor")
		}
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, windows.ERROR_PATH_NOT_FOUND) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return false, err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return false, nil
}

func validateCustomTarget(local, distribution, target, initialMode, previousRoot string, loc installedLocationResult, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	normTarget, ok := isValidLocalCandidatePath(target)
	if !ok {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory must be a valid local path below drive root")}
	}
	if utf16Len(normTarget) > 180 {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory path exceeds 180 UTF-16 code units")}
	}
	if !fixedDrive(normTarget) {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target directory must be on a local fixed drive")}
	}
	if err := assertNoReparseAncestors(normTarget, false); err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return &InspectExitError{Code: InspectExitPathWritable, Err: err}
		}
		return &InspectExitError{Code: InspectExitPathInvalid, Err: err}
	}
	canonTarget, canonErr := canonicalizeTargetPath(normTarget)
	if canonErr != nil {
		if errors.Is(canonErr, os.ErrPermission) || errors.Is(canonErr, windows.ERROR_ACCESS_DENIED) {
			return &InspectExitError{Code: InspectExitPathWritable, Err: canonErr}
		}
		return &InspectExitError{Code: InspectExitPathInvalid, Err: canonErr}
	}
	if err := isProtectedOrConflictingRoot(canonTarget, local, distribution); err != nil {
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
		canonPrev := normPrev
		if resolvedPrev, err := canonicalizeTargetPath(normPrev); err == nil {
			canonPrev = resolvedPrev
		}
		// Exact same registered directory is an in-place upgrade, always valid once active install is verified.
		if strings.EqualFold(canonTarget, canonPrev) {
			return nil
		}
		// Relocation target must not nest inside or enclose the old installation root.
		if pathsOverlap(canonTarget, canonPrev) {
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

	otherDistRoots, distErr := knownOtherDistributionRoots(distribution, reader)
	if distErr != nil {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: distErr}
	}
	for _, otherRoot := range otherDistRoots {
		if pathsOverlap(canonTarget, otherRoot) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("installation directory cannot overlap another EduWork distribution installation")}
		}
	}
	portableRoots, portableErr := knownPortableSourceRoots(local, distribution)
	if portableErr != nil {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: portableErr}
	}
	for _, portableRoot := range portableRoots {
		if pathsOverlap(canonTarget, portableRoot) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("installation directory cannot overlap a portable EduWork directory")}
		}
	}
	nested, nestErr := ancestorContainsEduWorkInstall(canonTarget)
	if nestErr != nil {
		if errors.Is(nestErr, os.ErrPermission) || errors.Is(nestErr, windows.ERROR_ACCESS_DENIED) {
			return &InspectExitError{Code: InspectExitPathWritable, Err: nestErr}
		}
		return &InspectExitError{Code: InspectExitPathInvalid, Err: nestErr}
	}
	if nested {
		return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("installation directory cannot be nested inside another EduWork installation")}
	}

	info, statErr := os.Lstat(canonTarget)
	if statErr == nil {
		if !info.IsDir() {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("target path already exists and is not a directory")}
		}
		entries, readErr := os.ReadDir(canonTarget)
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
	pid      uint32
	exeName  string
	fullPath string
	pathErr  error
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

// collectInstalledExeNames walks root (without following reparse points) to collect
// executable names that a legacy uninstaller's fallback process check might match.
func collectInstalledExeNames(root string) map[string]bool {
	names := map[string]bool{
		"eduwork-electron.exe": true,
	}
	norm, ok := isValidLocalCandidatePath(root)
	if !ok {
		return names
	}
	stack := []string{norm}
	for len(stack) > 0 {
		dir := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			full := filepath.Join(dir, entry.Name())
			info, err := os.Lstat(full)
			if err != nil || info.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if info.IsDir() {
				if ptr, pErr := windows.UTF16PtrFromString(full); pErr == nil {
					if attrs, aErr := windows.GetFileAttributes(ptr); aErr == nil && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
						stack = append(stack, full)
					}
				}
				continue
			}
			lower := strings.ToLower(entry.Name())
			if strings.HasSuffix(lower, ".exe") {
				names[lower] = true
			}
		}
	}
	return names
}

// checkRelocationProcessesWithEnum guards against legacy silent uninstallers force-killing
// running processes from the old root, new target, sibling prefix paths (matching EB
// allowOnlyOneInstallerInstance.nsh's boundary-less StartsWith('$INSTDIR')), or matching
// executable names whose full path cannot be verified.
func checkRelocationProcessesWithEnum(previousRoot, target string, enum processEnumerator) error {
	processes, err := enum()
	if err != nil {
		return &InspectExitError{Code: InspectExitRelocationConflict, Err: fmt.Errorf("cannot inspect running processes before relocation: %w", err)}
	}
	canonPrev := normalizeInstallPath(previousRoot)
	if resolved, rErr := canonicalizeTargetPath(canonPrev); rErr == nil {
		canonPrev = resolved
	}
	lowerPrevPrefix := strings.ToLower(canonPrev)
	exeNames := collectInstalledExeNames(canonPrev)

	hasConflict := false
	for _, proc := range processes {
		if proc.fullPath != "" {
			if pathIsInsideRoot(proc.fullPath, canonPrev) || pathIsInsideRoot(proc.fullPath, previousRoot) || pathIsInsideRoot(proc.fullPath, target) {
				return &InspectExitError{Code: InspectExitAppRunning, Err: fmt.Errorf("process %q (pid %d) is running inside the installation directory", proc.exeName, proc.pid)}
			}
			// Match legacy allowOnlyOneInstallerInstance.nsh boundary-less StartsWith('$INSTDIR').
			if lowerPrevPrefix != "" && strings.HasPrefix(strings.ToLower(proc.fullPath), lowerPrevPrefix) {
				hasConflict = true
			}
		} else if exeNames[strings.ToLower(proc.exeName)] {
			// Cannot rule out a matching process name with unreadable path (e.g. elevated or fallback kill).
			hasConflict = true
		}
		if strings.EqualFold(proc.exeName, "EduWork-Electron.exe") {
			hasConflict = true
		}
	}
	if hasConflict {
		return &InspectExitError{Code: InspectExitRelocationConflict, Err: errors.New("another matching EduWork or sibling-prefix process is running and could be interrupted while removing the previous installation")}
	}
	return nil
}

func verifyInstalledRuntimeCore(root string) error {
	pkgPath := filepath.Join(root, "resources", "app", "package.json")
	required := []string{
		filepath.Join(root, "EduWork-Electron.exe"),
		filepath.Join(root, "Uninstall EduWork-Electron.exe"),
		filepath.Join(root, "resources", "update", "EduWork-Updater.exe"),
		pkgPath,
		filepath.Join(root, "release.json"),
		filepath.Join(root, "version"),
	}
	for _, p := range required {
		if err := assertNoReparseAncestors(p, true); err != nil {
			return fmt.Errorf("required runtime file %q failed reparse check: %w", filepath.Base(p), err)
		}
		if err := requireMigrationPath(p); err != nil {
			return fmt.Errorf("required runtime file %q is unavailable: %w", filepath.Base(p), err)
		}
		info, err := os.Lstat(p)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("required runtime file %q is missing, empty, or invalid", filepath.Base(p))
		}
	}
	var appPkg map[string]json.RawMessage
	if err := readMigrationJSON(pkgPath, &appPkg); err != nil {
		return fmt.Errorf("app package.json is unreadable or invalid: %w", err)
	}
	rawMain, ok := appPkg["main"]
	if !ok {
		return errors.New("app package.json is missing main entry")
	}
	var mainEntry string
	if err := json.Unmarshal(rawMain, &mainEntry); err != nil {
		return fmt.Errorf("app package.json has invalid main entry: %w", err)
	}
	if mainEntry != "lib/main.js" {
		return fmt.Errorf("app package.json declares unsupported main entry %q", mainEntry)
	}
	appDir := filepath.Join(root, "resources", "app")
	entryPath := filepath.Join(appDir, filepath.FromSlash(mainEntry))
	if !pathIsInsideRoot(entryPath, appDir) {
		return errors.New("app entry path escapes resources/app")
	}
	if err := assertNoReparseAncestors(entryPath, true); err != nil {
		return fmt.Errorf("app entry %q failed reparse check: %w", mainEntry, err)
	}
	if err := requireMigrationPath(entryPath); err != nil {
		return fmt.Errorf("app entry %q is unavailable: %w", mainEntry, err)
	}
	entryInfo, err := os.Lstat(entryPath)
	if err != nil || !entryInfo.Mode().IsRegular() || entryInfo.Size() == 0 {
		return fmt.Errorf("app entry %q is missing, empty, or invalid", mainEntry)
	}
	return nil
}

func checkPostOldUninstallWithDeps(local, distribution, previousRoot string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	normPrev, ok := isValidLocalCandidatePath(previousRoot)
	if !ok {
		return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("previous installation directory is invalid")}
	}
	guid := installedAppGUID("org.eduwork." + distribution + ".electron")
	reg, regErr := reader(guid)
	if regErr != nil {
		return &InspectExitError{Code: InspectExitOldInstallPartial, Err: fmt.Errorf("cannot verify registry state after old uninstaller: %w", regErr)}
	}
	if len(reg.formatErrors) > 0 {
		return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("unexpected registry value types after old uninstaller: " + strings.Join(reg.formatErrors, "; "))}
	}
	// Never overwrite or ignore a foreign registration root E (in InstallLocation OR UninstallString).
	for _, regLoc := range []string{normalizeInstallPath(reg.privateLocation), normalizeInstallPath(reg.uninstallLoc)} {
		if regLoc != "" && !strings.EqualFold(regLoc, normPrev) {
			return &InspectExitError{Code: InspectExitOldInstallPartial, Err: fmt.Errorf("unexpected foreign installation registration %q appeared during relocation", regLoc)}
		}
	}
	if strings.TrimSpace(reg.uninstallString) != "" {
		expectedUninst := normalizeInstallPath(filepath.Join(normPrev, "Uninstall EduWork-Electron.exe"))
		actualUninst, perUserOnly := parseUninstallString(reg.uninstallString)
		if actualUninst == "" || !perUserOnly || !strings.EqualFold(actualUninst, expectedUninst) {
			return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("unexpected foreign or invalid UninstallString remained after old uninstaller")}
		}
	}

	oldExe := filepath.Join(normPrev, "EduWork-Electron.exe")
	_, exeErr := os.Lstat(oldExe)
	if errors.Is(exeErr, os.ErrNotExist) {
		return nil
	}
	// Old executable still exists (or could not be lstat'd); return 20 when C is still registered at
	// previousRoot and all checked runtime core files pass (diagnostic only; never authorizes deleting D).
	loc := resolveInstalledLocationWithDeps(local, distribution, reader, fixedDrive)
	if loc.Status == installedStatusFound && strings.EqualFold(loc.Root, normPrev) && verifyInstalledRuntimeCore(normPrev) == nil {
		return &InspectExitError{Code: InspectExitOldInstallStillAlive, Err: errors.New("previous installation is still registered and checked runtime core files are present")}
	}
	return &InspectExitError{Code: InspectExitOldInstallPartial, Err: errors.New("previous installation is in a partial state after uninstallation")}
}

type regularFileIdentity struct {
	volumeSerial uint32
	indexHigh    uint32
	indexLow     uint32
}

func inspectSingleLinkRegularFile(path string) (regularFileIdentity, bool) {
	var id regularFileIdentity
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return id, false
	}
	attrs, err := windows.GetFileAttributes(ptr)
	if err != nil {
		return id, false
	}
	if attrs&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return id, false
	}
	h, err := windows.CreateFile(ptr, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return id, false
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return id, false
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 || info.NumberOfLinks != 1 {
		return id, false
	}
	return regularFileIdentity{
		volumeSerial: info.VolumeSerialNumber,
		indexHigh:    info.FileIndexHigh,
		indexLow:     info.FileIndexLow,
	}, true
}

// refreshShortcutsInDir updates existing single-link regular .lnk files in dir whose
// target points to <previousRoot>\EduWork-Electron.exe so they point to <target>\EduWork-Electron.exe.
// It never creates new shortcuts and re-verifies file identity & nlink==1 right before Save.
func refreshShortcutsInDir(dir, previousRoot, target string) (int, error) {
	normPrev, okPrev := isValidLocalCandidatePath(previousRoot)
	normTarget, okTarget := isValidLocalCandidatePath(target)
	if !okPrev || !okTarget || strings.EqualFold(normPrev, normTarget) {
		return 0, nil
	}
	if err := assertNoReparseAncestors(dir, true); err != nil {
		return 0, err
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
	comInitErr := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED)
	if comInitErr != nil {
		var oleErr *ole.OleError
		// S_FALSE (1) still increments the COM init refcount and must be paired with CoUninitialize.
		if !errors.As(comInitErr, &oleErr) || oleErr.Code() != 1 {
			return 0, comInitErr
		}
	}
	defer ole.CoUninitialize()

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
	var failures []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".lnk") {
			continue
		}
		lnkPath := filepath.Join(dir, entry.Name())
		beforeID, ok := inspectSingleLinkRegularFile(lnkPath)
		if !ok {
			continue
		}
		res, err := oleutil.CallMethod(shell, "CreateShortcut", lnkPath)
		if err != nil {
			failures = append(failures, fmt.Sprintf("%s: open failed: %v", entry.Name(), err))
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
				failures = append(failures, fmt.Sprintf("%s: read target failed: %v", entry.Name(), err))
				return
			}
			defer tp.Clear()
			currentTarget := normalizeInstallPath(tp.ToString())
			if !strings.EqualFold(currentTarget, oldExe) {
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "TargetPath", newExe); err != nil {
				failures = append(failures, fmt.Sprintf("%s: set target failed: %v", entry.Name(), err))
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "WorkingDirectory", normTarget); err != nil {
				failures = append(failures, fmt.Sprintf("%s: set cwd failed: %v", entry.Name(), err))
				return
			}
			if _, err := oleutil.PutProperty(shortcut, "IconLocation", newExe+",0"); err != nil {
				failures = append(failures, fmt.Sprintf("%s: set icon failed: %v", entry.Name(), err))
				return
			}
			afterID, stillOK := inspectSingleLinkRegularFile(lnkPath)
			if !stillOK || afterID != beforeID {
				failures = append(failures, fmt.Sprintf("%s: file identity changed before save", entry.Name()))
				return
			}
			if _, err := oleutil.CallMethod(shortcut, "Save"); err != nil {
				failures = append(failures, fmt.Sprintf("%s: save failed: %v", entry.Name(), err))
				return
			}
			updated++
		}()
	}
	if len(failures) > 0 {
		return updated, errors.New(strings.Join(failures, "; "))
	}
	return updated, nil
}

func refreshRelocatedDesktopShortcuts(local, distribution, previousRoot, target string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	loc := resolveInstalledLocationWithDeps(local, distribution, reader, fixedDrive)
	normTarget := normalizeInstallPath(target)
	if loc.Status != installedStatusFound || !strings.EqualFold(loc.Root, normTarget) {
		return errors.New("refusing to refresh desktop shortcuts because target is not the active registered installation")
	}
	desktopDir, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0)
	if err != nil || !filepath.IsAbs(desktopDir) {
		return fmt.Errorf("cannot resolve Desktop folder: %w", err)
	}
	_, err = refreshShortcutsInDir(desktopDir, previousRoot, normTarget)
	return err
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
		if err := verifyInstalledRuntimeCore(normTarget); err != nil {
			return err
		}
		if installed.ProductVersion != expectedVersion {
			return fmt.Errorf("staged metadata version %q does not match expected %q", installed.ProductVersion, expectedVersion)
		}
		return nil
	case "post-old-uninstall":
		return checkPostOldUninstallWithDeps(local, distribution, previousRoot, reader, fixedDrive)
	case "refresh-relocated-shortcuts":
		return refreshRelocatedDesktopShortcuts(local, distribution, previousRoot, target, reader, fixedDrive)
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
		return validateCustomTarget(local, distribution, target, initialMode, previousRoot, loc, reader, fixedDrive)
	case "installer-pre-promote":
		if normTarget == "" {
			return errors.New("target directory is required")
		}
		switch initialMode {
		case "fresh":
			return validateCustomTarget(local, distribution, target, "fresh", "", loc, reader, fixedDrive)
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
		if err := validateCustomTarget(local, distribution, target, "registered", normPrev, loc, reader, fixedDrive); err != nil {
			return err
		}
		return checkRelocationProcessesWithEnum(normPrev, normTarget, procEnum)
	case "installer-pre-old-uninstall":
		// Re-verify C dual keys, C identity, promoted D payload, AND process isolation immediately
		// before launching the pinned old uninstaller (blocks E drift and TOCTOU).
		normPrev := normalizeInstallPath(previousRoot)
		if normPrev == "" || normTarget == "" || strings.TrimSpace(expectedVersion) == "" {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("previous-root, target, and expected-version are required")}
		}
		if loc.Status != installedStatusFound || !strings.EqualFold(loc.Root, normPrev) {
			return &InspectExitError{Code: InspectExitPathInvalid, Err: errors.New("registered installation changed before running previous uninstaller")}
		}
		installedD, _, err := verifyInstalledRootPayload(normTarget, local, distribution, fixedDrive)
		if err != nil {
			return err
		}
		if err := verifyInstalledRuntimeCore(normTarget); err != nil {
			return err
		}
		if installedD.ProductVersion != expectedVersion {
			return fmt.Errorf("promoted payload version %q does not match expected %q", installedD.ProductVersion, expectedVersion)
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
