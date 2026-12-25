//go:build windows

package updater

import (
	"crypto/sha1"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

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
		val, _, valErr := privateKey.GetStringValue("InstallLocation")
		privateKey.Close()
		if valErr == nil {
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
		if val, _, valErr := uninstallKey.GetStringValue("InstallLocation"); valErr == nil {
			reg.uninstallLoc = val
		} else if !errors.Is(valErr, registry.ErrNotExist) {
			uninstallKey.Close()
			return reg, valErr
		}
		if val, _, valErr := uninstallKey.GetStringValue("UninstallString"); valErr == nil {
			reg.uninstallString = val
		} else if !errors.Is(valErr, registry.ErrNotExist) {
			uninstallKey.Close()
			return reg, valErr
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

func extractUninstallExecutable(uninstallString string) string {
	s := strings.TrimSpace(uninstallString)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, `"`) {
		if end := strings.Index(s[1:], `"`); end > 0 {
			return normalizeInstallPath(s[1 : 1+end])
		}
		return ""
	}
	if idx := strings.IndexAny(s, " \t"); idx > 0 {
		return normalizeInstallPath(s[:idx])
	}
	return normalizeInstallPath(s)
}

func verifyInstalledRootPayload(root, distribution string) (migrationIdentity, string, error) {
	var installed migrationIdentity
	if !filepath.IsAbs(root) || len(root) <= 3 {
		return installed, "", errors.New("installed EduWork root path is invalid")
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
		return installed, "", errors.New("installed EduWork identity does not match the portable edition")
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

func resolveInstalledLocation(local, distribution string, reader installedRegistryReader) installedLocationResult {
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
		// Unregistered: ensure the default directory is not holding an unregistered installation.
		defaultRoot := filepath.Join(local, "Programs", "EduWork", distribution)
		if _, err := os.Lstat(filepath.Join(defaultRoot, "EduWork-Electron.exe")); err == nil {
			return installedLocationResult{
				Status: installedStatusCorrupt,
				Root:   defaultRoot,
				Error:  "found installed EduWork files at the default path without registry registration; repair or reinstall first",
			}
		}
		if _, err := os.Lstat(filepath.Join(defaultRoot, "resources", "app", "eduwork.desktop.json")); err == nil {
			return installedLocationResult{
				Status: installedStatusCorrupt,
				Root:   defaultRoot,
				Error:  "found EduWork metadata at the default path without registry registration; repair or reinstall first",
			}
		}
		return installedLocationResult{Status: installedStatusNotInstalled}
	}

	if privateLoc == "" {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Error:  "EduWork installation registration is missing InstallLocation; repair or reinstall first",
		}
	}
	if reg.uninstallExists && uninstallLoc != "" && !strings.EqualFold(privateLoc, uninstallLoc) {
		return installedLocationResult{
			Status: installedStatusCorrupt,
			Root:   privateLoc,
			Error:  "EduWork installation and uninstall registry locations do not match; repair or reinstall first",
		}
	}
	if reg.uninstallExists && reg.uninstallString != "" {
		expectedUninstaller := normalizeInstallPath(filepath.Join(privateLoc, "Uninstall EduWork-Electron.exe"))
		actualUninstaller := extractUninstallExecutable(reg.uninstallString)
		if actualUninstaller == "" || !strings.EqualFold(actualUninstaller, expectedUninstaller) {
			return installedLocationResult{
				Status: installedStatusCorrupt,
				Root:   privateLoc,
				Error:  "EduWork uninstall entry points to a different executable; repair or reinstall first",
			}
		}
	}

	installed, executable, verifyErr := verifyInstalledRootPayload(privateLoc, distribution)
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
		if err != nil || comparison < 0 {
			loc.Status = installedStatusNeedsUpdate
			return loc, errors.New("installed EduWork does not meet the migration version")
		}
		return loc, nil
	default:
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
