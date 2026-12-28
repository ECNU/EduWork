//go:build windows

package updater

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
)

func createDirJunctionForTest(link, target string) error {
	out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", link, target).CombinedOutput()
	if err != nil {
		return fmt.Errorf("mklink /J failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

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
	for _, name := range []string{"EduWork-Electron.exe", "Uninstall EduWork-Electron.exe", "release.json", "version"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("synthetic"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(appDir, "package.json"), []byte(`{"version":"`+version+`","type":"module","main":"lib/main.js"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	libDir := filepath.Join(appDir, "lib")
	if err := os.MkdirAll(libDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "main.js"), []byte("export {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	updateDir := filepath.Join(root, "resources", "update")
	if err := os.MkdirAll(updateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(updateDir, "EduWork-Updater.exe"), []byte("synthetic"), 0o600); err != nil {
		t.Fatal(err)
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

func runInspectInstallWithDeps(mode, local, distribution, target, initialMode, expectedVersion string, reader installedRegistryReader, fixedDrive fixedDriveChecker) error {
	return runInspectInstallWithAllDeps(mode, local, distribution, target, initialMode, "", expectedVersion, reader, fixedDrive, enumerateWindowsProcesses)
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

func assertInspectExitCode(t *testing.T, err error, wantCode int) {
	t.Helper()
	if wantCode == 0 {
		if err != nil {
			t.Fatalf("expected nil error, got: %v", err)
		}
		return
	}
	var exitErr *InspectExitError
	if !errors.As(err, &exitErr) || exitErr.Code != wantCode {
		t.Fatalf("expected InspectExitError code %d, got: %v", wantCode, err)
	}
}

func TestCollectInstalledExeNamesSkipsJunctions(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	// A directory ending in .exe is a container, not a process name.
	dir := filepath.Join(root, "工具.exe")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{filepath.Join(dir, "Helper.EXE"), filepath.Join(root, "notes.exe.txt"), filepath.Join(other, "foreign.exe")} {
		if err := os.WriteFile(file, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	junction := filepath.Join(root, "other")
	if err := createDirJunctionForTest(junction, other); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"helper.exe": true, "eduwork-electron.exe": true}
	if got := collectInstalledExeNames(root); !maps.Equal(got, want) {
		t.Fatalf("executable names = %v, want %v", got, want)
	}
	if collectInstalledExeNames(junction)["foreign.exe"] {
		t.Fatal("followed a redirected root")
	}
}

func TestValidateCustomTargetAndRelocationSafety(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(base, "LocalAppData")
	_ = os.MkdirAll(filepath.Join(local, "EduWork", "eduwork"), 0o700)
	_ = os.MkdirAll(filepath.Join(local, "Programs", "EduWork"), 0o700)

	oldRoot := filepath.Join(base, "OldC", "EduWork")
	seedInstalledFixture(t, oldRoot, "eduwork", "0.4.16")

	portableRoot := filepath.Join(base, "PortableCopy")
	_ = os.MkdirAll(portableRoot, 0o700)
	rawIntent, _ := json.Marshal(migrationIntent{
		SchemaVersion: 1, ID: "12345678-1234-4234-8234-123456789abc",
		Distribution: "eduwork", SourceRoot: portableRoot,
		SourceVersion: "0.4.16", InstallerVersion: "0.5.0",
	})
	_ = os.WriteFile(filepath.Join(local, "EduWork", "eduwork.portable-migration.json"), rawIntent, 0o600)

	schoolRoot := filepath.Join(base, "SchoolApp")
	seedInstalledFixture(t, schoolRoot, "eduwork-chatecnu", "0.5.0")

	validReader := func(guid string) (installedRegistration, error) {
		if guid == installedAppGUID("org.eduwork.eduwork.electron") {
			return installedRegistration{
				privateKeyExists: true, privateLocation: oldRoot,
				uninstallExists: true, uninstallLoc: oldRoot,
				uninstallString: `"` + filepath.Join(oldRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
				displayVersion:  "0.4.16",
			}, nil
		}
		if guid == installedAppGUID("org.eduwork.eduwork-chatecnu.electron") {
			return installedRegistration{
				privateKeyExists: true, privateLocation: schoolRoot,
				uninstallExists: true, uninstallLoc: schoolRoot,
				uninstallString: `"` + filepath.Join(schoolRoot, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
				displayVersion:  "0.5.0",
			}, nil
		}
		return installedRegistration{}, nil
	}
	emptyReader := func(string) (installedRegistration, error) { return installedRegistration{}, nil }
	alwaysFixed := func(string) bool { return true }
	noProcs := func() ([]runningProcessEntry, error) { return nil, nil }

	// 1. Empty existing dir, non-existent dir, and >180-UTF8-byte (<=180 UTF-16) Chinese path are accepted.
	emptyD := filepath.Join(base, "Apps", "EduWorkEmpty")
	_ = os.MkdirAll(emptyD, 0o700)
	newD := filepath.Join(base, "Apps", "EduWorkNew")
	chineseSeg := strings.Repeat("华", 65) // 195 UTF-8 bytes, 65 UTF-16 units
	chineseD := filepath.Join(base, chineseSeg)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", emptyD, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", chineseD, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", newD, "fresh", "", "", emptyReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-promote", local, "eduwork", newD, "fresh", "", "", emptyReader, alwaysFixed, noProcs), 0)

	// >180 UTF-16 units rejected
	tooLongD := filepath.Join(base, strings.Repeat("a", 185))
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", tooLongD, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitPathInvalid)

	// 2. Exact same registered root is accepted as in-place upgrade.
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", oldRoot, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), 0)

	// 2b. Large (200 KiB) inline .eduwork-migration.json receipt is still enforced.
	largePortable := filepath.Join(base, "LargeReceiptPortable")
	_ = os.MkdirAll(largePortable, 0o700)
	largeReceipt := fmt.Sprintf(`{"schemaVersion":2,"state":"imported","distribution":"eduwork","sourceRoot":%q,"padding":%q}`, largePortable, strings.Repeat("x", 180*1024))
	_ = os.WriteFile(filepath.Join(local, "EduWork", "eduwork", ".eduwork-migration.json"), []byte(largeReceipt), 0o600)

	// 3. Bidirectional overlap with old root, data dir, updater cache, other distribution (default & custom),
	// portable source (intent & 200 KiB receipt), and school install ancestor are rejected with exit 10.
	nestedInsideOld := filepath.Join(oldRoot, "SubEmpty")
	parentOfOld := filepath.Dir(oldRoot)
	dataSub := filepath.Join(local, "EduWork", "eduwork", "sub")
	updaterCache := filepath.Join(local, "eduwork-installer-eduwork-updater", "sub")
	otherCache := filepath.Join(local, "eduwork-installer-eduwork-chatecnu-updater")
	otherDistDefault := filepath.Join(local, "Programs", "EduWork", "eduwork-chatecnu")
	insidePortable := filepath.Join(portableRoot, "sub")
	insideLargePortable := filepath.Join(largePortable, "sub")
	insideSchool := filepath.Join(schoolRoot, "sub")
	existingFile := filepath.Join(base, "Apps", "afile.txt")
	_ = os.WriteFile(existingFile, []byte("x"), 0o600)

	for name, bad := range map[string]string{
		"nested inside old root":     nestedInsideOld,
		"parent of old root":         parentOfOld,
		"inside data space":          dataSub,
		"own updater cache":          updaterCache,
		"other updater cache":        otherCache,
		"other dist default":         otherDistDefault,
		"inside portable root":       insidePortable,
		"inside 200KiB receipt root": insideLargePortable,
		"inside school install":      insideSchool,
		"existing file":              existingFile,
		"shared Programs":            filepath.Join(local, "Programs"),
		"shared Programs\\EduWork":   filepath.Join(local, "Programs", "EduWork"),
	} {
		err := runInspectInstallWithAllDeps("validate-target", local, "eduwork", bad, "registered", oldRoot, "", validReader, alwaysFixed, noProcs)
		var exitErr *InspectExitError
		if !errors.As(err, &exitErr) || exitErr.Code != InspectExitPathInvalid {
			t.Errorf("%s (%s): expected exit %d, got %v", name, bad, InspectExitPathInvalid, err)
		}
	}

	// 4. Non-empty unrelated directory is rejected with exit 11 (ownership).
	nonEmpty := filepath.Join(base, "Apps", "SharedNonEmpty")
	_ = os.MkdirAll(nonEmpty, 0o700)
	_ = os.WriteFile(filepath.Join(nonEmpty, "unrelated.txt"), []byte("keep"), 0o600)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", nonEmpty, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitPathOwnership)

	// 5. Relocation process checks:
	// - running inside oldRoot/target -> 13
	// - sibling-prefix path (e.g. OldC\EduWork-Tools\helper.exe matching legacy StartsWith) -> 14
	// - other EduWork-Electron.exe or unreadable matching installed exe name -> 14
	// - unrelated SYSTEM process with unreadable path (svchost.exe) -> allowed (0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-relocate", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, func() ([]runningProcessEntry, error) {
		return []runningProcessEntry{{pid: 4, exeName: "svchost.exe"}}, nil
	}), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-relocate", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, func() ([]runningProcessEntry, error) {
		return []runningProcessEntry{{pid: 42, exeName: "EduWork-Host.exe", fullPath: filepath.Join(oldRoot, "resources", "EduWork-Host.exe")}}, nil
	}), InspectExitAppRunning)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-relocate", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, func() ([]runningProcessEntry, error) {
		return []runningProcessEntry{{pid: 45, exeName: "helper.exe", fullPath: oldRoot + `-Tools\helper.exe`}}, nil
	}), InspectExitRelocationConflict)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-relocate", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, func() ([]runningProcessEntry, error) {
		return []runningProcessEntry{{pid: 43, exeName: "EduWork-Electron.exe", fullPath: filepath.Join(schoolRoot, "EduWork-Electron.exe")}}, nil
	}), InspectExitRelocationConflict)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-relocate", local, "eduwork", newD, "registered", oldRoot, "", validReader, alwaysFixed, func() ([]runningProcessEntry, error) {
		return []runningProcessEntry{{pid: 44, exeName: "EduWork-Updater.exe"}}, nil
	}), InspectExitRelocationConflict)

	// 6. verifyPromotedPayload and installer-pre-old-uninstall enforce full runtime core (including declared main entry) and reject E drift.
	promotedD := filepath.Join(base, "Apps", "PromotedD")
	seedInstalledFixture(t, promotedD, "eduwork", "0.5.0")
	assertInspectExitCode(t, verifyPromotedPayload(promotedD, local, "eduwork", "0.5.0", alwaysFixed), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", validReader, alwaysFixed, noProcs), 0)
	if err := verifyPromotedPayload(promotedD, local, "eduwork", "0.5.1", alwaysFixed); err == nil {
		t.Fatal("verifyPromotedPayload accepted mismatched version")
	}
	if err := runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.1", validReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("installer-pre-old-uninstall accepted mismatched version")
	}
	// Missing/empty/unsupported main entry, invalid/oversized package.json, and empty executables in promoted D
	// must stop BEFORE launching old uninstaller.
	dMain := filepath.Join(promotedD, "resources", "app", "lib", "main.js")
	dPkg := filepath.Join(promotedD, "resources", "app", "package.json")
	if err := os.Remove(dMain); err != nil {
		t.Fatal(err)
	}
	if err := runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", validReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("installer-pre-old-uninstall accepted promoted D missing lib/main.js")
	}
	if err := os.WriteFile(dMain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", validReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("installer-pre-old-uninstall accepted empty lib/main.js")
	}
	if err := verifyPromotedPayload(promotedD, local, "eduwork", "0.5.0", alwaysFixed); err == nil {
		t.Fatal("verifyPromotedPayload accepted empty lib/main.js")
	}
	if err := os.WriteFile(dMain, []byte("export {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	oversizedPkg := `{"version":"0.5.0","main":"lib/main.js","pad":"` + strings.Repeat("x", 9000) + `"}`
	for _, badMain := range []string{
		`{"version":"0.5.0"}`,
		`{"version":"0.5.0","MAIN":"lib/main.js"}`,
		`{"version":"0.5.0","main":" lib/main.js"}`,
		`{"version":"0.5.0","main":"../evil.js"}`,
		`{"version":"0.5.0","main":"other.js"}`,
		`{"version":"0.5.0","main":"C:\\evil.js"}`,
		`{invalid`,
		oversizedPkg,
	} {
		if err := os.WriteFile(dPkg, []byte(badMain), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", validReader, alwaysFixed, noProcs); err == nil {
			t.Fatalf("installer-pre-old-uninstall accepted invalid package.json (len=%d)", len(badMain))
		}
		if err := verifyPromotedPayload(promotedD, local, "eduwork", "0.5.0", alwaysFixed); err == nil {
			t.Fatalf("verifyPromotedPayload accepted invalid package.json (len=%d)", len(badMain))
		}
	}
	if err := os.WriteFile(dPkg, []byte(`{"version":"0.5.0","type":"module","main":"lib/main.js"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// Empty main executable or uninstaller in promoted D must also be rejected by verifyInstalledRuntimeCore.
	for _, exeName := range []string{"EduWork-Electron.exe", "Uninstall EduWork-Electron.exe"} {
		exePath := filepath.Join(promotedD, exeName)
		if err := os.WriteFile(exePath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", validReader, alwaysFixed, noProcs); err == nil {
			t.Fatalf("installer-pre-old-uninstall accepted zero-byte %s", exeName)
		}
		if err := os.WriteFile(exePath, []byte("synthetic"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Registry drifted to E -> installer-pre-old-uninstall rejects!
	foreignE := filepath.Join(base, "ForeignE")
	seedInstalledFixture(t, foreignE, "eduwork", "0.5.0")
	driftedReader := func(guid string) (installedRegistration, error) {
		if guid == installedAppGUID("org.eduwork.eduwork.electron") {
			return installedRegistration{
				privateKeyExists: true, privateLocation: foreignE,
				uninstallExists: true, uninstallLoc: foreignE,
				uninstallString: `"` + filepath.Join(foreignE, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
				displayVersion:  "0.5.0",
			}, nil
		}
		return installedRegistration{}, nil
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-old-uninstall", local, "eduwork", promotedD, "registered", oldRoot, "0.5.0", driftedReader, alwaysFixed, noProcs), InspectExitPathInvalid)

	// 7. post-old-uninstall distinguishes: checked-core-present (20), partial/damaged/foreign-E (21), and old EXE absent (0).
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitOldInstallStillAlive)
	// Foreign registration E appeared while C is still present -> partial (21)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", driftedReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Missing resources/app/lib/main.js in C -> partial (21), while in-place reinstall at C still passes init/validate/pre-promote and non-empty preserved D stays rejected with 11!
	oldMain := filepath.Join(oldRoot, "resources", "app", "lib", "main.js")
	if err := os.Remove(oldMain); err != nil {
		t.Fatal(err)
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-init", local, "eduwork", oldRoot, "registered", "", "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", oldRoot, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-pre-promote", local, "eduwork", oldRoot, "registered", "", "", validReader, alwaysFixed, noProcs), 0)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("validate-target", local, "eduwork", promotedD, "registered", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitPathOwnership)
	// Empty resources/app/lib/main.js in C -> partial (21)
	if err := os.WriteFile(oldMain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Restore entry, then remove EduWork-Updater.exe -> partial (21)
	if err := os.WriteFile(oldMain, []byte("export {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitOldInstallStillAlive)
	_ = os.Remove(filepath.Join(oldRoot, "resources", "update", "EduWork-Updater.exe"))
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Registry gone while old EXE still exists -> partial (21)
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", emptyReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Old EXE removed while dual registry keys still point to C -> post-old-uninstall returns 0,
	// AND rerunning installer-init for registered C fails closed (corrupt) so recovery is not silently bypassed.
	_ = os.Remove(filepath.Join(oldRoot, "EduWork-Electron.exe"))
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", validReader, alwaysFixed, noProcs), 0)
	if err := runInspectInstallWithAllDeps("installer-init", local, "eduwork", oldRoot, "registered", "", "", validReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("installer-init accepted registered C after old executable disappeared")
	}
	// Old EXE removed + foreign registration E -> still partial (21)!
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", driftedReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Old EXE removed + ARP key has ONLY UninstallString pointing to E -> partial (21)!
	foreignUninstOnlyReader := func(guid string) (installedRegistration, error) {
		if guid == installedAppGUID("org.eduwork.eduwork.electron") {
			return installedRegistration{
				uninstallExists: true,
				uninstallString: `"` + filepath.Join(foreignE, "Uninstall EduWork-Electron.exe") + `" /currentuser`,
			}, nil
		}
		return installedRegistration{}, nil
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", foreignUninstOnlyReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Old EXE removed + registry formatErrors -> partial (21)!
	formatErrReader := func(guid string) (installedRegistration, error) {
		if guid == installedAppGUID("org.eduwork.eduwork.electron") {
			return installedRegistration{
				privateKeyExists: true,
				formatErrors:     []string{"private InstallLocation is not REG_SZ"},
			}, nil
		}
		return installedRegistration{}, nil
	}
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", formatErrReader, alwaysFixed, noProcs), InspectExitOldInstallPartial)
	// Old EXE removed + clean registry -> cleanly uninstalled (0); fresh init succeeds when default root is absent,
	// and fails closed when default root has leftover unregistered files.
	assertInspectExitCode(t, runInspectInstallWithAllDeps("post-old-uninstall", local, "eduwork", "", "", oldRoot, "", emptyReader, alwaysFixed, noProcs), 0)
	defaultRoot := filepath.Join(local, "Programs", "EduWork", "eduwork")
	assertInspectExitCode(t, runInspectInstallWithAllDeps("installer-init", local, "eduwork", defaultRoot, "fresh", "", "", emptyReader, alwaysFixed, noProcs), 0)
	if err := os.MkdirAll(defaultRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(defaultRoot, "leftover.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runInspectInstallWithAllDeps("installer-init", local, "eduwork", defaultRoot, "fresh", "", "", emptyReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("installer-init fresh accepted non-empty default root")
	}

	// 8. Reparse point on resources/app/lib must be rejected by verifyInstalledRuntimeCore.
	reparseRoot := filepath.Join(base, "Apps", "ReparseEntry")
	seedInstalledFixture(t, reparseRoot, "eduwork", "0.5.0")
	realLib := filepath.Join(base, "Apps", "ExternalLib")
	if err := os.MkdirAll(realLib, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realLib, "main.js"), []byte("export {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reparseLib := filepath.Join(reparseRoot, "resources", "app", "lib")
	if err := os.RemoveAll(reparseLib); err != nil {
		t.Fatal(err)
	}
	if err := createDirJunctionForTest(reparseLib, realLib); err != nil {
		t.Fatalf("createDirJunctionForTest failed: %v", err)
	}
	if err := verifyInstalledRuntimeCore(reparseRoot); err == nil {
		t.Fatal("verifyInstalledRuntimeCore accepted directory junction at resources/app/lib")
	}

	// 9. refresh-relocated-shortcuts refuses when target is not the active registered installation.
	if err := runInspectInstallWithAllDeps("refresh-relocated-shortcuts", local, "eduwork", promotedD, "", oldRoot, "", emptyReader, alwaysFixed, noProcs); err == nil {
		t.Fatal("refresh-relocated-shortcuts accepted unregistered target")
	}
}

func TestRefreshShortcutsInDirUpdatesOnlyMatchingSingleLinkShortcuts(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	desktopDir := filepath.Join(base, "Desktop")
	_ = os.MkdirAll(desktopDir, 0o700)
	oldRoot := filepath.Join(base, "OldC")
	newRoot := filepath.Join(base, "NewD")
	otherRoot := filepath.Join(base, "OtherApp")
	for _, dir := range []string{oldRoot, newRoot, otherRoot} {
		_ = os.MkdirAll(dir, 0o700)
	}
	oldExe := filepath.Join(oldRoot, "EduWork-Electron.exe")
	newExe := filepath.Join(newRoot, "EduWork-Electron.exe")
	otherExe := filepath.Join(otherRoot, "Other.exe")
	for _, f := range []string{oldExe, newExe, otherExe} {
		_ = os.WriteFile(f, []byte("exe"), 0o600)
	}

	// Empty desktop must NOT create any new shortcut.
	if n, err := refreshShortcutsInDir(desktopDir, oldRoot, newRoot); err != nil || n != 0 {
		t.Fatalf("empty desktop: n=%d err=%v, want 0/nil", n, err)
	}
	entries, _ := os.ReadDir(desktopDir)
	if len(entries) != 0 {
		t.Fatalf("refreshShortcutsInDir created unexpected shortcut on empty desktop: %v", entries)
	}

	// WScript supplies independent, ASCII-only fixtures. The native Unicode
	// round trip and the 8.3 alias are covered by the shortcut package.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil {
		t.Fatal(err)
	}
	defer ole.CoUninitialize()
	unk, err := oleutil.CreateObject("WScript.Shell")
	if err != nil {
		t.Fatal(err)
	}
	defer unk.Release()
	shell, err := unk.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		t.Fatal(err)
	}
	defer shell.Release()
	open := func(path string) *ole.IDispatch {
		t.Helper()
		res, err := oleutil.CallMethod(shell, "CreateShortcut", path)
		if err != nil {
			t.Fatal(err)
		}
		return res.ToIDispatch()
	}
	createLnk := func(path, target, cwd string) {
		t.Helper()
		sc := open(path)
		defer sc.Release()
		for key, value := range map[string]string{
			"TargetPath": target, "WorkingDirectory": cwd, "IconLocation": target + ",0",
			"Description": "My shortcut", "Arguments": "--user-flag",
		} {
			if _, err := oleutil.PutProperty(sc, key, value); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := oleutil.CallMethod(sc, "Save"); err != nil {
			t.Fatal(err)
		}
	}
	check := func(path, key, want string) {
		t.Helper()
		sc := open(path)
		defer sc.Release()
		value, err := oleutil.GetProperty(sc, key)
		if err != nil {
			t.Fatal(err)
		}
		defer value.Clear()
		if !strings.EqualFold(value.ToString(), want) {
			t.Fatalf("%s: %s=%q want %q", path, key, value.ToString(), want)
		}
	}

	matchingLnk := filepath.Join(desktopDir, "EduWork.lnk")
	otherLnk := filepath.Join(desktopDir, "Other.lnk")
	hardLnk := filepath.Join(desktopDir, "HardLinked.lnk")
	hardPeer := filepath.Join(base, "HardPeer.lnk")
	createLnk(matchingLnk, oldExe, oldRoot)
	createLnk(otherLnk, otherExe, otherRoot)
	createLnk(hardLnk, oldExe, oldRoot)
	if err := os.Link(hardLnk, hardPeer); err != nil {
		t.Fatal(err)
	}

	if err := os.Remove(oldExe); err != nil {
		t.Fatal(err)
	}
	updated, err := refreshShortcutsInDir(desktopDir, oldRoot, newRoot)
	if err != nil || updated != 1 {
		t.Fatalf("refreshShortcutsInDir: updated=%d err=%v, want 1/nil", updated, err)
	}
	check(matchingLnk, "TargetPath", newExe)
	check(matchingLnk, "WorkingDirectory", newRoot)
	check(matchingLnk, "IconLocation", newExe+",0")
	check(matchingLnk, "Description", "My shortcut")
	check(matchingLnk, "Arguments", "--user-flag")
	check(otherLnk, "TargetPath", otherExe)
	check(hardLnk, "TargetPath", oldExe)
	check(hardPeer, "TargetPath", oldExe)
}

func TestRepairRequiresMissingRegisteredTarget(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(base, "原位置")
	reg := installedRegistration{privateKeyExists: true, privateLocation: old, uninstallExists: true, uninstallLoc: old, displayVersion: "0.4.16", uninstallString: "\"" + filepath.Join(old, "Uninstall EduWork-Electron.exe") + "\" /currentuser"}
	reader := func(guid string) (installedRegistration, error) {
		if guid == installedAppGUID("org.eduwork.eduwork.electron") {
			return reg, nil
		}
		return installedRegistration{}, nil
	}
	check := func(mode string, want bool) {
		t.Helper()
		err := inspectRepair(mode, filepath.Join(base, "Local"), "eduwork", old, old, "0.4.16", "0.5.0", reader, isFixedLocalDrive, func() ([]runningProcessEntry, error) { return nil, nil })
		if (err == nil) != want {
			t.Fatalf("%s allowed = %v, want %v (%v)", mode, err == nil, want, err)
		}
	}
	check("installer-init", true)
	check("installer-pre-promote", true)
	check("installer-pre-register", false)
	reg.uninstallExists = false
	check("installer-init", false)
	reg.uninstallExists = true
	seedInstalledFixture(t, old, "eduwork", "0.5.0")
	check("installer-init", false)
	check("installer-pre-promote", false)
	check("installer-pre-register", true)
	reg.displayVersion = "0.4.17"
	check("installer-pre-register", false)
}
