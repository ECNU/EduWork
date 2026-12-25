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

func TestResolveInstalledLocationStrictClassificationAndBoundaries(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	customRoot := filepath.Join(base, "中文目录 CustomApps", "EduWork")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")
	alwaysFixed := func(string) bool { return true }

	validReg := installedRegistration{
		privateKeyExists: true,
		privateLocation:  customRoot + `\`,
		uninstallExists:  true,
		uninstallLoc:     customRoot,
		uninstallString:  `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
		displayVersion:   "0.5.0",
	}

	// 1. Not installed (no keys, absent default dir)
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	res := resolveInstalledLocationWithDeps(local, "eduwork", emptyReader, alwaysFixed)
	if res.Status != installedStatusNotInstalled {
		t.Fatalf("empty state = %+v, want not_installed", res)
	}

	// 2. Installed in custom Unicode directory with complete matching keys + /currentuser UninstallString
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

	// 4. All corrupt registry variants -> corrupt, preserving safe local candidateRoots (and excluding UNC/relative garbage!)
	corruptRegs := map[string]installedRegistration{
		"location mismatch": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: filepath.Join(base, "OtherDir"),
			uninstallString: validReg.uninstallString,
		},
		"missing private key": {
			uninstallExists: true, uninstallLoc: customRoot, uninstallString: validReg.uninstallString,
		},
		"missing uninstall key": {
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
		"UninstallString conflicting /allusers": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser /allusers`,
		},
		"UNC / relative / non-letter drive garbage": {
			privateKeyExists: true, privateLocation: `\\server\share\EduWork`,
			uninstallExists: true, uninstallLoc: `1:\Apps\EduWork`,
			uninstallString: `"1:\Apps\EduWork\Uninstall EduWork-Electron.exe" /currentuser`,
		},
		"wrong value type preserves readable candidates": {
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: validReg.uninstallString,
			formatErrors:    []string{"uninstall DisplayVersion is not REG_SZ"},
		},
	}
	for name, reg := range corruptRegs {
		r := func(string) (installedRegistration, error) { return reg, nil }
		got, gErr := resolveInstalledMigrationWithReader(local, "eduwork", "0.5.0", r)
		if got.Status != installedStatusCorrupt || !errors.Is(gErr, errInstalledRegistrationCorrupt) {
			t.Errorf("case %q: got (%+v, %v), want corrupt", name, got, gErr)
		}
		if name == "location mismatch" && len(got.CandidateRoots) != 2 {
			t.Errorf("location mismatch should expose both candidate roots, got %v", got.CandidateRoots)
		}
		if name == "UNC / relative / non-letter drive garbage" && len(got.CandidateRoots) != 0 {
			t.Errorf("invalid paths must not enter candidateRoots, got %v", got.CandidateRoots)
		}
		if name == "wrong value type preserves readable candidates" && (got.RegistryUnreadable || got.Unverifiable || len(got.CandidateRoots) != 1) {
			t.Errorf("format error must not mark unreadable/unverifiable and must keep candidateRoots: %+v", got)
		}
	}

	// 5. Registry read failure sets RegistryUnreadable=true & Unverifiable=true
	readFail := resolveInstalledLocationWithDeps(local, "eduwork", func(string) (installedRegistration, error) {
		return installedRegistration{}, errors.New("access denied")
	}, alwaysFixed)
	if readFail.Status != installedStatusCorrupt || !readFail.RegistryUnreadable || !readFail.Unverifiable {
		t.Fatalf("read failure = %+v, want corrupt + RegistryUnreadable + Unverifiable", readFail)
	}
	// Non-fixed drive on unregistered default dir must also set Unverifiable=true
	nonFixedDefault := resolveInstalledLocationWithDeps(local, "eduwork", emptyReader, func(string) bool { return false })
	if nonFixedDefault.Status != installedStatusCorrupt || !nonFixedDefault.Unverifiable {
		t.Fatalf("non-fixed default dir = %+v, want corrupt + Unverifiable", nonFixedDefault)
	}

	// 6. Protected directory boundaries: shared %LOCALAPPDATA%\Programs, Programs\EduWork, data space, ProgramFiles subdir
	for _, bad := range []string{
		filepath.Join(local, "Programs"),
		filepath.Join(local, "Programs", "EduWork"),
		filepath.Join(local, "Programs", "EduWork", "eduwork-chatecnu"),
		filepath.Join(local, "EduWork", "eduwork"),
		filepath.Join(os.Getenv("ProgramFiles"), "EduWork"),
	} {
		if err := isProtectedOrConflictingRoot(bad, local, "eduwork"); err == nil {
			t.Errorf("protected/conflicting root %q was accepted", bad)
		}
	}

	// 7. Invalid productVersion must be corrupt regardless of minimum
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

	// 8. Non-empty unregistered default dir must be corrupt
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

func TestRunInspectInstallModesBindInitialStateAndVersion(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	customRoot := filepath.Join(base, "中文路径", "EduWork")
	otherRoot := filepath.Join(base, "CopiedUninstaller")
	seedInstalledFixture(t, customRoot, "eduwork", "0.5.0")
	_ = os.MkdirAll(otherRoot, 0o700)
	alwaysFixed := func(string) bool { return true }

	validReader := func(string) (installedRegistration, error) {
		return installedRegistration{
			privateKeyExists: true, privateLocation: customRoot,
			uninstallExists: true, uninstallLoc: customRoot,
			uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
			displayVersion:  "0.5.0",
		}, nil
	}
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	defaultRoot := filepath.Join(local, "Programs", "EduWork", "eduwork")

	// installer-init & installer-pre-promote bind initial fresh vs registered state
	if err := runInspectInstallWithDeps("installer-init", local, "eduwork", defaultRoot, "fresh", "", emptyReader, alwaysFixed); err != nil {
		t.Fatalf("fresh init failed: %v", err)
	}
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", defaultRoot, "fresh", "", validReader, alwaysFixed); err == nil {
		t.Fatal("fresh pre-promote accepted mid-install registration drift")
	}
	if err := runInspectInstallWithDeps("installer-init", local, "eduwork", customRoot, "registered", "", validReader, alwaysFixed); err != nil {
		t.Fatalf("registered init failed: %v", err)
	}
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", customRoot, "registered", "", emptyReader, alwaysFixed); err == nil {
		t.Fatal("registered pre-promote accepted disappeared registration")
	}
	if err := runInspectInstallWithDeps("installer-pre-promote", local, "eduwork", otherRoot, "registered", "", validReader, alwaysFixed); err == nil {
		t.Fatal("registered pre-promote accepted drifted directory")
	}

	// verify-registration enforces matching expectedVersion in BOTH metadata and ARP DisplayVersion (missing/whitespace/stale all rejected!)
	if err := runInspectInstallWithDeps("verify-registration", local, "eduwork", customRoot, "", "0.5.0", validReader, alwaysFixed); err != nil {
		t.Fatalf("verify-registration matching version failed: %v", err)
	}
	if err := runInspectInstallWithDeps("verify-registration", local, "eduwork", customRoot, "", "0.5.1", validReader, alwaysFixed); err == nil {
		t.Fatal("verify-registration accepted stale metadata version")
	}
	for name, badDisplay := range map[string]string{
		"missing DisplayVersion":    "",
		"whitespace DisplayVersion": "   ",
		"stale DisplayVersion":      "0.4.16",
	} {
		arpReader := func(string) (installedRegistration, error) {
			return installedRegistration{
				privateKeyExists: true, privateLocation: customRoot,
				uninstallExists: true, uninstallLoc: customRoot,
				uninstallString: `"` + filepath.Join(customRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
				displayVersion:  badDisplay,
			}, nil
		}
		if err := runInspectInstallWithDeps("verify-registration", local, "eduwork", customRoot, "", "0.5.0", arpReader, alwaysFixed); err == nil {
			t.Errorf("verify-registration accepted %s (metadata=0.5.0, DisplayVersion=%q)", name, badDisplay)
		}
	}

	// uninstaller accepts matching registered dir, rejects copied/other dir AND unregistered state
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", customRoot, "", "", validReader, alwaysFixed); err != nil {
		t.Fatalf("uninstaller valid match failed: %v", err)
	}
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", otherRoot, "", "", validReader, alwaysFixed); err == nil {
		t.Fatal("uninstaller accepted mismatched directory")
	}
	if err := runInspectInstallWithDeps("uninstaller", local, "eduwork", otherRoot, "", "", emptyReader, alwaysFixed); err == nil {
		t.Fatal("uninstaller accepted unregistered directory")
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

	// Corrupt -> error + 0 starts + 0 setups
	cache, intentPath, instPath, digest, sz := makeCase("corrupt", "0.5.0")
	starts, setups := 0, 0
	corruptReader := func(string) (installedRegistration, error) {
		return installedRegistration{privateKeyExists: true, privateLocation: customRoot}, nil
	}
	err = runMigrationInstallerWithDeps(cache, intentPath, local, portableRoot, desktop, "intent-1", instPath, "sha256", digest, sz,
		corruptReader,
		func(string) error { starts++; return nil },
		func(_ string, f *os.File) error { f.Close(); setups++; return nil },
	)
	if !errors.Is(err, errInstalledRegistrationCorrupt) || starts != 0 || setups != 0 {
		t.Fatalf("corrupt case: err=%v starts=%d setups=%d, want errInstalledRegistrationCorrupt and 0/0", err, starts, setups)
	}

	// Not installed -> 0 starts + 1 setup
	cache, intentPath, instPath, digest, sz = makeCase("fresh", "0.5.0")
	starts, setups = 0, 0
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	err = runMigrationInstallerWithDeps(cache, intentPath, local, portableRoot, desktop, "intent-1", instPath, "sha256", digest, sz,
		emptyReader,
		func(string) error { starts++; return nil },
		func(_ string, f *os.File) error { f.Close(); setups++; return nil },
	)
	if err != nil || starts != 0 || setups != 1 {
		t.Fatalf("not_installed case: err=%v starts=%d setups=%d, want nil and 0/1", err, starts, setups)
	}

	// Valid custom found -> 1 start + 0 setups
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

	// Valid custom older version -> needs_update -> 0 starts + 1 setup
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
