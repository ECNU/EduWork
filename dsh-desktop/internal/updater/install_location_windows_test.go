//go:build windows

package updater

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func seedInstalledFixture(t *testing.T, root, distribution, version string) {
	t.Helper()
	appDir := filepath.Join(root, "resources", "app")
	if err := os.MkdirAll(appDir, 0o700); err != nil {
		t.Fatal(err)
	}
	identity := migrationIdentity{
		SchemaVersion:  1,
		Shell:          "electron",
		DataLayout:     "installed",
		Distribution:   distribution,
		AppID:          "org.eduwork." + distribution + ".electron",
		ProductName:    "EduWork",
		ProductVersion: version,
	}
	raw, err := json.Marshal(identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "eduwork.desktop.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"EduWork-Electron.exe", "Uninstall EduWork-Electron.exe"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("synthetic"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInstalledAppGUIDMatchesElectronBuilder(t *testing.T) {
	// Verified against locked app-builder-lib@26.17.0 NsisTarget.js UUID.v5(appId, 50e065bc-3134-11e6-9bab-38c9862bdaf3).
	cases := map[string]string{
		"org.eduwork.eduwork.electron":          "0eef2cd5-ab1b-5365-b33d-28fbbc9f567a",
		"org.eduwork.eduwork-chatecnu.electron": "6c021f92-18b1-5385-a35c-046d0212407f",
	}
	for appID, want := range cases {
		if got := installedAppGUID(appID); got != want {
			t.Errorf("installedAppGUID(%q) = %q, want %q", appID, got, want)
		}
	}
}

func TestResolveInstalledLocationSupportsCustomDirectoryAndDistinguishesStates(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	customRoot := filepath.Join(base, "CustomApps", "EduWork")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")

	// 1. Not installed (no keys, clean default dir)
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	res, err := resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", emptyReader)
	if res.Status != installedStatusNotInstalled || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("empty state = (%+v, %v), want not_installed + ErrNotExist", res, err)
	}

	// 2. Installed in a custom non-default directory with matching private + uninstall keys
	customReader := func(guid string) (installedRegistration, error) {
		if guid != "0eef2cd5-ab1b-5365-b33d-28fbbc9f567a" {
			t.Fatalf("unexpected guid %s", guid)
		}
		return installedRegistration{
			privateKeyExists: true,
			privateLocation:  customRoot + `\`,
			uninstallExists:  true,
			uninstallLoc:     customRoot,
			uninstallString:  `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", customReader)
	if err != nil || res.Status != installedStatusFound || res.Root != customRoot || res.Executable != filepath.Join(customRoot, "EduWork-Electron.exe") {
		t.Fatalf("custom found = (%+v, %v)", res, err)
	}

	// 3. Installed in custom directory, but older than minimum -> needs_update
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.1", customReader)
	if res.Status != installedStatusNeedsUpdate || err == nil || errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("needs update = (%+v, %v)", res, err)
	}

	// 4. Corrupt: private and uninstall InstallLocation disagree
	mismatchReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true,
			privateLocation:  customRoot,
			uninstallExists:  true,
			uninstallLoc:     filepath.Join(base, "OtherDir"),
		}, nil
	}
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", mismatchReader)
	if res.Status != installedStatusCorrupt || !errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("mismatched registration = (%+v, %v), want corrupt", res, err)
	}

	// 5. Corrupt: uninstall key exists without private InstallLocation
	partialReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			uninstallExists: true,
			uninstallLoc:    customRoot,
		}, nil
	}
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", partialReader)
	if res.Status != installedStatusCorrupt || !errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("partial registration = (%+v, %v), want corrupt", res, err)
	}

	// 6. Corrupt: registered directory is offline / missing
	offlineReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true,
			privateLocation:  filepath.Join(base, "OfflineDrive", "EduWork"),
		}, nil
	}
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", offlineReader)
	if res.Status != installedStatusCorrupt || !errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("offline registration = (%+v, %v), want corrupt", res, err)
	}

	// 7. Corrupt: unregistered files exist at default location
	defaultRoot := filepath.Join(local, "Programs", "EduWork", "eduwork")
	seedInstalledFixture(t, defaultRoot, "eduwork", "0.5.0")
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", emptyReader)
	if res.Status != installedStatusCorrupt || !errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("unregistered default dir = (%+v, %v), want corrupt", res, err)
	}
}
