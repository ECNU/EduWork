//go:build windows

package updater

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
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

func TestResolveInstalledLocationStrictClassification(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	customRoot := filepath.Join(base, "CustomApps", "EduWork")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")
	alwaysFixed := func(string) bool { return true }

	validReg := installedRegistration{
		privateKeyExists: true,
		privateLocation:  customRoot + `\`,
		uninstallExists:  true,
		uninstallLoc:     customRoot,
		uninstallString:  `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
	}

	// 1. Not installed (no keys, absent default dir)
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	res := resolveInstalledLocationWithDeps(local, "eduwork", emptyReader, alwaysFixed)
	if res.Status != installedStatusNotInstalled {
		t.Fatalf("empty state = %+v, want not_installed", res)
	}

	// 2. Installed in custom directory with complete matching keys + /currentuser UninstallString
	customReader := func(guid string) (installedRegistration, error) {
		if guid != "0eef2cd5-ab1b-5365-b33d-28fbbc9f567a" {
			t.Fatalf("unexpected guid %s", guid)
		}
		return validReg, nil
	}
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", customReader)
	if err != nil || res.Status != installedStatusFound || res.Root != customRoot || res.Executable != filepath.Join(customRoot, "EduWork-Electron.exe") {
		t.Fatalf("custom found = (%+v, %v)", res, err)
	}

	// 3. Older valid installed version -> needs_update
	res, err = resolveInstalledMigrationWithReader(local, "eduwork", "0.5.1", customReader)
	if res.Status != installedStatusNeedsUpdate || err == nil || errors.Is(err, errInstalledRegistrationCorrupt) {
		t.Fatalf("needs update = (%+v, %v)", res, err)
	}

	// 4. All corrupt registry / payload variants must be classified as corrupt (never found or needs_update)
	corruptRegs := map[string]installedRegistration{
		"location mismatch": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: filepath.Join(base, "OtherDir"),
			uninstallString: validReg.uninstallString,
		},
		"missing private key": {
			uninstallExists: true, uninstallLoc: customRoot, uninstallString: validReg.uninstallString,
		},
		"missing uninstall key (reverse partial)": {
			privateKeyExists: true, privateLocation: customRoot,
		},
		"missing uninstall InstallLocation": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallString: validReg.uninstallString,
		},
		"missing UninstallString": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
		},
		"UninstallString without /currentuser": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `"`,
		},
		"offline drive": {
			privateKeyExists: true, privateLocation: filepath.Join(base, "Offline", "EduWork"),
			uninstallExists: true, uninstallLoc: filepath.Join(base, "Offline", "EduWork"),
			uninstallString: `"` + filepath.Join(base, "Offline", "EduWork", "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		},
	}
	for name, reg := range corruptRegs {
		r := func(string) (installedRegistration, error) { return reg, nil }
		got, gErr := resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", r)
		if got.Status != installedStatusCorrupt || !errors.Is(gErr, errInstalledRegistrationCorrupt) {
			t.Errorf("case %q: got (%+v, %v), want corrupt", name, got, gErr)
		}
	}

	// 5. Reject non-fixed drive
	nonFixed := resolveInstalledLocationWithDeps(local, "eduwork", customReader, func(string) bool { return false })
	if nonFixed.Status != installedStatusCorrupt {
		t.Fatalf("non-fixed drive = %+v, want corrupt", nonFixed)
	}

	// 6. Reject portable package or other distribution pointed to by both keys
	portableRoot := filepath.Join(base, "PortableCopy")
	seedInstalledFixture(t, portableRoot, "eduwork", "0.5.0")
	// Overwrite dataLayout to "" (portable)
	rawPortable, _ := json.Marshal(migrationIdentity{
		SchemaVersion: 1, Shell: "electron", DataLayout: "", Distribution: "eduwork",
		AppID: "org.eduwork.eduwork.electron", ProductVersion: "0.5.0",
	})
	_ = os.WriteFile(filepath.Join(portableRoot, "resources", "app", "eduwork.desktop.json"), rawPortable, 0o600)
	portableReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: portableRoot,
			uninstallExists: true, uninstallLoc: portableRoot,
			uninstallString: `"` + filepath.Join(portableRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	if got := resolveInstalledLocationWithDeps(local, "eduwork", portableReader, alwaysFixed); got.Status != installedStatusCorrupt {
		t.Fatalf("portable dir disguised as installed = %+v, want corrupt", got)
	}

	// 7. Invalid / empty productVersion must be corrupt even when minimum is set or empty
	badVerRoot := filepath.Join(base, "BadVer")
	seedInstalledFixture(t, badVerRoot, "eduwork", "not-a-semver")
	badVerReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: badVerRoot,
			uninstallExists: true, uninstallLoc: badVerRoot,
			uninstallString: `"` + filepath.Join(badVerRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	for _, min := range []string{"", "0.5.0"} {
		got, gErr := resolveInstalledMigrationWithReader(local, "eduwork", min, badVerReader)
		if got.Status != installedStatusCorrupt || !errors.Is(gErr, errInstalledRegistrationCorrupt) {
			t.Errorf("invalid productVersion (min=%q): got (%+v, %v), want corrupt", min, got, gErr)
		}
	}

	// 8. Reject overlap with personal data space (%LOCALAPPDATA%\EduWork)
	dataOverlap := filepath.Join(local, "EduWork", "eduwork")
	seedInstalledFixture(t, dataOverlap, "eduwork", "0.5.0")
	overlapReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: dataOverlap,
			uninstallExists: true, uninstallLoc: dataOverlap,
			uninstallString: `"` + filepath.Join(dataOverlap, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	if got := resolveInstalledLocationWithDeps(local, "eduwork", overlapReader, alwaysFixed); got.Status != installedStatusCorrupt {
		t.Fatalf("data overlap = %+v, want corrupt", got)
	}

	// 9. Unregistered default dir with any leftover file (e.g., only uninstaller) must be corrupt
	defaultRoot := filepath.Join(local, "Programs", "EduWork", "eduwork")
	if err := os.MkdirAll(defaultRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(defaultRoot, "leftover.tmp"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := resolveInstalledLocationWithDeps(local, "eduwork", emptyReader, alwaysFixed); got.Status != installedStatusCorrupt {
		t.Fatalf("non-empty unregistered default dir = %+v, want corrupt", got)
	}
}

func TestRunInspectInstallModesEnforceOwnershipAndMatch(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	customRoot := filepath.Join(base, "CustomApps", "EduWork")
	otherRoot := filepath.Join(base, "CopiedUninstaller")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")
	_ = os.MkdirAll(otherRoot, 0o700)
	alwaysFixed := func(string) bool { return true }

	validReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }

	// Uninstaller mode: accepts matching registered dir, rejects copied/other dir AND rejects unregistered state
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", customRoot, validReader, alwaysFixed); err != nil {
		t.Fatalf("uninstaller valid match failed: %v", err)
	}
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", otherRoot, validReader, alwaysFixed); err == nil {
		t.Fatal("uninstaller accepted mismatched directory")
	}
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", otherRoot, emptyReader, alwaysFixed); err == nil {
		t.Fatal("uninstaller accepted unregistered directory")
	}

	// Installer pre-promote: accepts matching dir, rejects drift
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", customRoot, validReader, alwaysFixed); err != nil {
		t.Fatalf("pre-promote match failed: %v", err)
	}
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", otherRoot, validReader, alwaysFixed); err == nil {
		t.Fatal("pre-promote accepted drifted directory")
	}
	defaultRoot := filepath.Join(local, "Programs", "EduWork", "eduwork")
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", defaultRoot, emptyReader, alwaysFixed); err != nil {
		t.Fatalf("pre-promote fresh default failed: %v", err)
	}
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", otherRoot, emptyReader, alwaysFixed); err == nil {
		t.Fatal("pre-promote fresh accepted non-default target")
	}
}

func TestRunMigrationInstallerWhitelistDispatchZeroSideEffectsOnCorrupt(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	portableRoot := filepath.Join(base, "Portable")
	customRoot := filepath.Join(base, "CustomInstalled")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")

	desktop := migrationIdentity{
		SchemaVersion: 1, Shell: "electron", Distribution: "eduwork",
		ProductName: "EduWork", ProductVersion: "0.5.0",
	}
	makeCase := func(name string, instVer string) (string, string, string, string, int64) {
		dir := filepath.Join(base, "case-"+name)
		cache := filepath.Join(dir, "eduwork.portable-installers")
		instDir := filepath.Join(cache, "installer-123-abc")
		_ = os.MkdirAll(instDir, 0o700)
		instPath := filepath.Join(instDir, "EduWork-Setup-"+instVer+"-x64.exe")
		payload := []byte("synthetic setup bytes")
		_ = os.WriteFile(instPath, payload, 0o600)
		intentPath := filepath.Join(dir, "eduwork.portable-migration.json")
		rawIntent, _ := json.Marshal(migrationIntent{
			SchemaVersion: 1, ID: "intent-1", Distribution: "eduwork",
			SourceRoot: portableRoot, SourceVersion: "0.5.0", InstallerVersion: instVer,
		})
		_ = os.WriteFile(intentPath, rawIntent, 0o600)
		return cache, intentPath, instPath, fmt.Sprintf("%x", sha256.Sum256(payload)), int64(len(payload))
	}

	// Corrupt registration -> 0 app starts AND 0 setup launches
	cache, intentPath, instPath, digest, sz := makeCase("corrupt", "0.5.0")
	starts, setups := 0, 0
	corruptReader := func(string) (installedRegistration, error) {
		return installedRegistration{privateKeyExists: true, privateLocation: customRoot}, nil // missing uninstall key
	}
	err = runMigrationInstallerWithDeps(cache, intentPath, local, portableRoot, desktop, "intent-1", instPath, "sha256", digest, sz,
		corruptReader,
		func(string) error { starts++; return nil },
		func(_ string, f *os.File) error { f.Close(); setups++; return nil },
	)
	if err == nil || starts != 0 || setups != 0 {
		t.Fatalf("corrupt case: err=%v starts=%d setups=%d, want error and 0/0", err, starts, setups)
	}

	// Valid custom found (same version) -> 1 app start, 0 setup launches
	cache, intentPath, instPath, digest, sz = makeCase("found", "0.5.0")
	starts, setups = 0, 0
	validReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		}, nil
	}
	err = runMigrationInstallerWithDeps(cache, intentPath, local, portableRoot, desktop, "intent-1", instPath, "sha256", digest, sz,
		validReader,
		func(exe string) error {
			if exe != filepath.Join(customRoot, "EduWork-Electron.exe") {
				t.Errorf("wrong exe %s", exe)
			}
			starts++
			return nil
		},
		func(_ string, f *os.File) error { f.Close(); setups++; return nil },
	)
	if err != nil || starts != 1 || setups != 0 {
		t.Fatalf("found case: err=%v starts=%d setups=%d, want nil and 1/0", err, starts, setups)
	}

	// Valid custom older version -> needs_update -> 0 app starts, 1 setup launch
	cache, intentPath, instPath, digest, sz = makeCase("upgrade", "0.5.1")
	starts, setups = 0, 0
	err = runMigrationInstallerWithDeps(cache, intentPath, local, portableRoot, desktop, "intent-1", instPath, "sha256", digest, sz,
		validReader,
		func(string) error { starts++; return nil },
		func(_ string, f *os.File) error { f.Close(); setups++; return nil },
	)
	if err != nil || starts != 0 || setups != 1 {
		t.Fatalf("upgrade case: err=%v starts=%d setups=%d, want nil and 0/1", err, starts, setups)
	}
}
