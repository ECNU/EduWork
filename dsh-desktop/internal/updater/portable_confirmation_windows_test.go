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

	"github.com/ecnu/chatecnu-work-dsh-desktop/internal/installguard"
)

func TestInstallerMigrationDecision(t *testing.T) {
	const distribution = "fixture"
	const version = "0.4.16-dev.20261217.1"
	for _, scenario := range []string{"upgrade", "same", "cancel", "error", "claimed", "wrong-installer", "wrong-version", "invalid", "missing-date", "unexpected-field"} {
		t.Run(scenario, func(t *testing.T) {
			local, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(local, "EduWork")
			root := filepath.Join(local, "旧便携版")
			cache := filepath.Join(dir, distribution+".portable-installers")
			installer := filepath.Join(cache, "installer-123-ABCdef", "Product-Setup-"+version+"-x64.exe")
			path := filepath.Join(dir, distribution+".portable-migration.json")
			desktop := filepath.Join(root, "resources", "app", "eduwork.desktop.json")
			input := migrationIntent{1, "f1ad5907-6b98-4722-8943-6bf975577f89", distribution, root, "0.4.15", version}
			if scenario == "same" {
				input.SourceVersion = version
			}
			if scenario == "wrong-version" {
				input.InstallerVersion = "0.4.14"
			}
			if scenario == "wrong-installer" {
				installer = filepath.Join(dir, filepath.Base(installer))
			}
			for _, folder := range []string{filepath.Dir(desktop), filepath.Dir(installer), cache} {
				if err := os.MkdirAll(folder, 0700); err != nil {
					t.Fatal(err)
				}
			}
			write := func(name string, value any) []byte {
				t.Helper()
				raw, err := json.Marshal(value)
				if err != nil {
					t.Fatal(err)
				}
				raw = append(raw, '\n')
				if err := os.WriteFile(name, raw, 0600); err != nil {
					t.Fatal(err)
				}
				return raw
			}
			if scenario == "claimed" {
				write(filepath.Join(dir, distribution+".migration-"+input.ID+"-123-fixture"), true)
			}
			if scenario == "invalid" {
				input.ID = "not-a-uuid"
			}
			write(desktop, migrationIdentity{SchemaVersion: 1, Distribution: distribution, Shell: "electron", ProductVersion: input.SourceVersion, ProductName: "Product", PortableMigration: true})
			write(installer, "synthetic")
			row := map[string]any{"schemaVersion": input.SchemaVersion, "id": input.ID, "distribution": input.Distribution,
				"sourceRoot": input.SourceRoot, "sourceVersion": input.SourceVersion, "installerVersion": input.InstallerVersion,
				"createdAt": "2026-12-17T00:00:00.000Z"}
			if scenario == "missing-date" {
				delete(row, "createdAt")
			}
			if scenario == "unexpected-field" {
				row["extra"] = true
			}
			raw := write(path, row)
			release, err := installguard.Acquire(cache)
			if err != nil {
				t.Fatal(err)
			}
			defer release()
			asked := false
			result, err := decideInstallerMigration(local, distribution, version, installer, func(same bool) (bool, error) {
				asked = true
				if same != (scenario == "same") {
					t.Fatal("wrong confirmation mode")
				}
				if os.Rename(path, path+".replaced") == nil {
					t.Fatal("intent could be replaced during confirmation")
				}
				if scenario == "error" {
					return false, errors.New("dialog unavailable")
				}
				return scenario != "cancel", nil
			})
			current, readErr := os.ReadFile(path)
			switch scenario {
			case "cancel":
				if !asked || err != nil || result != "cancelled" || !errors.Is(readErr, os.ErrNotExist) {
					t.Fatalf("cancellation did not withdraw the intent: %s %v %v", result, err, readErr)
				}
				return
			case "upgrade", "same":
				if !asked || err != nil || result != fmt.Sprintf("%x", sha256.Sum256(raw)) {
					t.Fatalf("approval is not bound to the intent: %s %v", result, err)
				}
			default:
				if asked != (scenario == "error") || err == nil || result != "" {
					t.Fatalf("unexpected decision asked=%v result=%s err=%v", asked, result, err)
				}
			}
			if readErr != nil || string(current) != string(raw) {
				t.Fatalf("intent changed after %s", scenario)
			}
		})
	}
}
