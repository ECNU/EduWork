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
	"strings"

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
}

type installedLocationResult struct {
	Status     installedLocationStatus `json:"status"`
	Root       string                  `json:"root,omitempty"`
	Executable string                  `json:"executable,omitempty"`
	Version    string                  `json:"version,omitempty"`
	Error      string                  `json:"error,omitempty"`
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

func readHKCUInstalledRegistration(appGUID string) (installedRegistration, error) {
	var reg installedRegistration
	const access = registry.QUERY_VALUE | registry.WOW64_64KEY

	privateKey, err := registry.OpenKey(registry.CURRENT_USER, `Software\`+appGUID, access)
	if err == nil {
		reg.privateKeyExists = true
		val, valType, valErr := privateKey.GetStringValue("InstallLocation")
		privateKey.Close()
		if valErr == nil {
			if valType != registry.SZ {
				return reg, errors.New("private InstallLocation is not REG_SZ")
			}
			reg.privateLocation = val
		} else if !errors.Is(valErr, registry.ErrNotExist) {
			return reg, valErr
		}
	} else if !errors.Is(err, registry.ErrNotExist) {
		return reg, err
	}

	uninstallKey, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall\`+appGUID, access)
	if err == nil {
		reg.uninstallExists = true
		val, valType, valErr := uninstallKey.GetStringValue("InstallLocation")
		if valErr == nil {
			if valType != registry.SZ {
				uninstallKey.Close()
				return reg, errors.New("uninstall InstallLocation is not REG_SZ")
			}
			reg.uninstallLoc = val
		} else if !errors.Is(valErr, registry.ErrNotExist) {
			uninstallKey.Close()
			return reg, valErr
		}
		uStr, uType, uErr := uninstallKey.GetStringValue("UninstallString")
		if uErr == nil {
			if uType != registry.SZ {
				uninstallKey.Close()
				return reg, errors.New("UninstallString is not REG_SZ")
			}
			reg.uninstallString = uStr
		} else if !errors.Is(uErr, registry.ErrNotExist) {
			uninstallKey.Close()
			return reg, uErr
		}
		uninstallKey.Close()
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

func isProtectedOrConflictingRoot(root, local, distribution string) error {
	norm := normalizeInstallPath(root)
	if !filepath.IsAbs(norm) || len(norm) <= 3 || strings.HasPrefix(norm, `\\`) {
		return errors.New("installed EduWork root must be a local directory below drive root")
	}
	// Reject exact matches with well-known Windows system/profile roots.
	for _, envName := range []string{"LOCALAPPDATA", "APPDATA", "USERPROFILE", "WINDIR", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"} {
		val := normalizeInstallPath(os.Getenv(envName))
		if val != "" && strings.EqualFold(norm, val) {
			return fmt.Errorf("installed EduWork root cannot be protected directory %s", envName)
		}
	}
	// Reject anything inside %WINDIR% / %SystemRoot%.
	for _, sysEnv := range []string{"WINDIR", "SystemRoot"} {
		val := normalizeInstallPath(os.Getenv(sysEnv))
		if val != "" && pathsOverlap(norm, val) {
			return errors.New("installed EduWork root cannot overlap Windows system directory")
		}
	}
	// Reject overlap with personal data / migration space (%LOCALAPPDATA%\EduWork).
	if local != "" {
		dataSpace := filepath.Join(local, "EduWork")
		if pathsOverlap(norm, dataSpace) {
			return errors.New("installed EduWork root cannot overlap personal data directory")
		}
		// Reject default program directories belonging to another EduWork distribution.
		programsRoot := normalizeInstallPath(filepath.Join(local, "Programs", "EduWork"))
		if strings.EqualFold(norm, programsRoot) {
			return errors.New("installed EduWork root cannot be shared Programs\\EduWork parent")
		}
		prefix := strings.ToLower(programsRoot + `\`)
		lowerNorm := strings.ToLower(norm)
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

func parseUninstallString(uninstallString string) (exe string, hasCurrentUser bool) {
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
	for _, field := range strings.Fields(rest) {
		if strings.EqualFold(field, "/currentuser") {
			hasCurrentUser = true
			break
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
	if err := requireMigrationPath(executable); err != nil {
		return installed, "", err
	}
	info, err := os.Lstat(executable)
	if err != nil || !info.Mode().IsRegular() {
		return installed, "", errors.New("installed EduWork executable is missing or invalid")
	}
	uninstaller := filepath.Join(root, "Uninstall EduWork-Electron.exe")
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
			Status: installedStatusCorrupt,
			Error:  fmt.Sprintf("failed to read EduWork installation registration: %v", err),
		}
	}

	privateLoc := normalizeInstallPath(reg.privateLocation)
	uninstallLoc := normalizeInstallPath(reg.uninstallLoc)

	if !reg.privateKeyExists && !reg.uninstallExists {
		// Unregistered: confirm default directory is either absent or completely empty.
		defaultRoot := filepath.Join(local, "Programs", "EduWork", distribution)
		entries, readErr := os.ReadDir(defaultRoot)
		if readErr == nil {
			if len(entries) > 0 {
				return installedLocationResult{
					Status: installedStatusCorrupt,
					Root:   defaultRoot,
					Error:  "found files at the default EduWork directory without registry registration; repair or clean up first",
				}
			}
			return installedLocationResult{Status: installedStatusNotInstalled}
		}
		if errors.Is(readErr, os.ErrNotExist) {
			return installedLocationResult{Status: installedStatusNotInstalled}
		}
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   defaultRoot,
			Error:  fmt.Sprintf("cannot inspect default EduWork directory: %v", readErr),
		}
	}

	// Both keys and values must exist and agree when registered.
	if !reg.privateKeyExists || privateLoc == "" {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   uninstallLoc,
			Error:  "EduWork installation registration is missing private InstallLocation; repair or reinstall first",
		}
	}
	if !reg.uninstallExists || uninstallLoc == "" {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   privateLoc,
			Error:  "EduWork uninstall registration is missing InstallLocation; repair or reinstall first",
		}
	}
	if !strings.EqualFold(privateLoc, uninstallLoc) {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   privateLoc,
			Error:  "EduWork installation and uninstall registry locations do not match; repair or reinstall first",
		}
	}
	expectedUninstaller := normalizeInstallPath(filepath.Join(privateLoc, "Uninstall EduWork-Electron.exe"))
	actualUninstaller, hasCurrentUser := parseUninstallString(reg.uninstallString)
	if actualUninstaller == "" || !strings.EqualFold(actualUninstaller, expectedUninstaller) || !hasCurrentUser {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   privateLoc,
			Error:  "EduWork UninstallString is missing, not per-user, or points to a different executable; repair or reinstall first",
		}
	}

	installed, executable, verifyErr := verifyInstalledRootPayload(privateLoc, local, distribution, fixedDrive)
	if verifyErr != nil {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   privateLoc,
			Error:  verifyErr.Error(),
		}
	}
	return installedLocationResult{
		Status:     installedStatusFound,
		Root:       privateLoc,
		Executable: executable,
		Version:    installed.ProductVersion,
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
// verifier shared by NSIS (installer & uninstaller) and Electron (installed-self).
func RunInspectInstall(args []string) error {
	options := flag.NewFlagSet("inspect-install", flag.ContinueOnError)
	mode := options.String("mode", "", "")
	distribution := options.String("distribution", "", "")
	target := options.String("target", "", "")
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
	return runInspectInstallWithDeps(*mode, local, *distribution, *target, readHKCUInstalledRegistration, isFixedLocalDrive)
}

func runInspectInstallWithDeps(mode, local, distribution, target string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	loc := resolveInstalledLocationWithDeps(local, distribution, reader, fixedDrive)
	normTarget := normalizeInstallPath(target)
	switch mode {
	case "installer":
		switch loc.Status {
		case installedStatusNotInstalled:
			fmt.Fprint(os.Stdout, "not_installed")
			return nil
		case installedStatusFound:
			fmt.Fprintf(os.Stdout, "found=%s", loc.Root)
			return nil
		default:
			return fmt.Errorf("%s", loc.Error)
		}
	case "installer-pre-promote":
		if normTarget == "" {
			return errors.New("target directory is required")
		}
		switch loc.Status {
		case installedStatusNotInstalled:
			defaultRoot := normalizeInstallPath(filepath.Join(local, "Programs", "EduWork", distribution))
			if !strings.EqualFold(normTarget, defaultRoot) {
				return errors.New("unregistered installation target does not match default directory")
			}
			return nil
		case installedStatusFound:
			if !strings.EqualFold(normTarget, loc.Root) {
				return errors.New("registered installation directory changed before promotion")
			}
			return nil
		default:
			return fmt.Errorf("%s", loc.Error)
		}
	case "verify-registration", "uninstaller", "installed-self":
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
