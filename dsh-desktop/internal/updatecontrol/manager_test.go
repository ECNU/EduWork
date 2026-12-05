package updatecontrol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ecnu/chatecnu-work-dsh-desktop/internal/updater"
)

func TestCheckSnapshotRetainsZIPAfterStaticManifestRedirect(t *testing.T) {
	const manifestPath = "/releases/stable/latest-windows-amd64.json"
	digest := strings.Repeat("a", 64)
	for _, redirected := range []bool{false, true} {
		t.Run(fmt.Sprintf("redirected=%t", redirected), func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if redirected && r.URL.Path == manifestPath {
					http.Redirect(w, r, "/mirror.json", http.StatusFound)
					return
				}
				fmt.Fprintf(w, `{"schemaVersion":1,"distribution":"eduwork","channel":"stable","version":"0.12.0","target":"windows-amd64","artifacts":[{"flavor":"offline","fileName":"electron.zip","bytes":12,"sha256":%q,"url":%q}],"portableMigration":{"fileName":"EduWork-Setup-0.12.0-x64.exe","bytes":1,"sha256":%q}}`,
					digest, "https://"+r.Host+"/releases/stable/0.12.0/electron.zip", digest)
			}))
			defer server.Close()
			original := http.DefaultTransport
			http.DefaultTransport = server.Client().Transport
			t.Cleanup(func() { http.DefaultTransport = original })

			root := t.TempDir()
			path := filepath.Join(root, "edition.json")
			payload := fmt.Sprintf(`{"schemaVersion":1,"distribution":"eduwork","manifestBaseURL":%q,"defaultPolicy":"stable","target":"windows-amd64","flavor":"offline"}`, server.URL+"/releases")
			if err := os.WriteFile(path, []byte(payload), 0600); err != nil {
				t.Fatal(err)
			}
			manager, err := New(Config{Version: "0.11.0", EditionPath: path, StateDir: root})
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := manager.Check(t.Context())
			if err != nil || snapshot.State != "available" || snapshot.LatestVersion != "0.12.0" || snapshot.Channel != "stable" {
				t.Fatalf("ZIP snapshot = %+v, %v", snapshot, err)
			}
			if artifact := manager.status.Artifact; artifact.FileName != "electron.zip" || artifact.Bytes != 12 || artifact.SHA256 != digest {
				t.Fatalf("ZIP retained for download = %+v", artifact)
			}
			if (snapshot.PortableMigration == nil) != redirected || (manager.Status().PortableMigration == nil) != redirected {
				t.Fatalf("migration snapshot = %+v, redirected = %t", snapshot.PortableMigration, redirected)
			}
		})
	}
}

func TestStableStartupDisarmsPreviouslyDownloadedDevelopment(t *testing.T) {
	for _, policy := range []string{"stable", "development"} {
		t.Run(policy, func(t *testing.T) {
			root := t.TempDir()
			pending := updater.PendingUpdate{SchemaVersion: 1, Version: "0.4.1-dev.20260928.1", Channel: "development", State: "ready", InstallOnNextStart: true}
			if err := updater.SavePending(root, pending); err != nil {
				t.Fatal(err)
			}
			manager, err := New(Config{Version: "0.4.0", EditionPath: writeEdition(t, root, policy), StateDir: root})
			if err != nil {
				t.Fatal(err)
			}
			saved, err := updater.LoadPending(root)
			if err != nil {
				t.Fatal(err)
			}
			if policy == "stable" {
				if saved.InstallOnNextStart || saved.State != "cancelled" || manager.Status().State == "ready" {
					t.Fatalf("dev update remains armed: %+v", saved)
				}
			} else if !saved.InstallOnNextStart || saved.State != "ready" {
				t.Fatalf("explicit dev choice lost: %+v", saved)
			}
		})
	}
}

func TestAssemblyDefaultSurvivesUpgradeAndPreservesUserChoice(t *testing.T) {
	for _, policy := range []string{"development", "stable"} {
		t.Run(policy, func(t *testing.T) {
			root := t.TempDir()
			config := Config{Version: "0.3.5-dev.20260913.1", DefaultPolicy: policy, EditionPath: writeEdition(t, root, "stable"), StateDir: filepath.Join(root, "state")}
			manager, err := New(config)
			if err != nil || manager.Status().Policy != policy {
				t.Fatalf("assembly default: %v %v", manager, err)
			}
			data, _ := os.ReadFile(manager.preferencesPath())
			var saved preferences
			if json.Unmarshal(data, &saved) != nil || saved.Source != "packaged-default" {
				t.Fatalf("missing default provenance: %s", data)
			}
			config.Version = "0.3.5"
			config.DefaultPolicy = "stable"
			upgraded, err := New(config)
			if err != nil || upgraded.Status().Policy != policy {
				t.Fatalf("Go/Electron upgrade changed origin policy: %v", err)
			}
			if _, err = upgraded.SetPolicy("stable"); err != nil {
				t.Fatal(err)
			}
			config.DefaultPolicy = "development"
			reloaded, err := New(config)
			if err != nil || reloaded.Status().Policy != "stable" {
				t.Fatalf("user choice overwritten: %v", err)
			}
		})
	}
}

func TestLegacyExplicitPreferenceWinsOverNewAssembly(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "update-preferences.json"), []byte(`{"schemaVersion":1,"policy":"development"}`), 0600); err != nil {
		t.Fatal(err)
	}
	m, err := New(Config{Version: "0.3.5", DefaultPolicy: "stable", EditionPath: writeEdition(t, root, "stable"), StateDir: root})
	if err != nil || m.Status().Policy != "development" {
		t.Fatalf("lost 0.2 channel: %v", err)
	}
}

func writeEdition(t *testing.T, root, policy string) string {
	t.Helper()
	path := filepath.Join(root, "update.json")
	payload := `{"schemaVersion":1,"manifestBaseURL":"https://updates.example.test/chatecnu-work/releases","defaultPolicy":"` + policy + `","target":"windows-amd64","flavor":"offline"}`
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestManagerAllowsExplicitlyDisabledPublicEdition(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "update.json")
	payload := `{"schemaVersion":1,"enabled":false,"manifestBaseURL":"","defaultPolicy":"stable","target":"windows-amd64","flavor":"online"}`
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Config{Version: "0.2.0", EditionPath: path, StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if status := manager.Status(); status.Enabled || status.State != "disabled" {
		t.Fatalf("disabled status = %#v", status)
	}
	manager.AutoCheck()
	if _, err := manager.Check(t.Context()); err == nil {
		t.Fatal("expected manual check to explain that updates are not configured")
	}
}

func TestBackgroundChecksPreserveAnActiveDownload(t *testing.T) {
	root := t.TempDir()
	manager, err := New(Config{Version: "0.3.3", EditionPath: writeEdition(t, root, "stable"), StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	manager.state = "downloading"
	manager.download = updater.DownloadStatus{DownloadedBytes: 500, TotalBytes: 1000}
	snapshot, err := manager.Check(t.Context())
	if err != nil || snapshot.State != "downloading" || snapshot.DownloadedBytes != 500 {
		t.Fatalf("background check discarded download: %#v, %v", snapshot, err)
	}
}

func TestNewerInstalledVersionDoesNotOfferCachedOlderDownload(t *testing.T) {
	root := t.TempDir()
	p := updater.PendingUpdate{SchemaVersion: 1, Version: "0.3.2", Channel: "stable", Flavor: "offline", ZIPPath: filepath.Join(root, "updates", "old.zip"), InstallDir: root, ExecutableName: "EduWork.exe", State: "ready", InstallOnNextStart: true}
	if err := updater.SavePending(root, p); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Config{Version: "0.3.3", EditionPath: writeEdition(t, root, "stable"), StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if manager.Status().State != "idle" {
		t.Fatal("offered cached downgrade")
	}
	if _, err := updater.LoadPending(root); !os.IsNotExist(err) {
		t.Fatal("stale scheduled receipt remains")
	}
}

func TestManagerDefaultsToDevelopmentAndPersistsChoice(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "state")
	config := Config{
		Version: "0.2.0-dev.1", EditionPath: writeEdition(t, root, "development"),
		StateDir: state, InstallDir: root, ExecutableName: "ChatECNU-Work.exe",
	}
	manager, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if got := manager.Status(); got.Policy != "development" || got.State != "idle" {
		t.Fatalf("unexpected initial status: %#v", got)
	}
	if _, err := manager.SetPolicy("stable"); err != nil {
		t.Fatal(err)
	}
	reloaded, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if got := reloaded.Status(); got.Policy != "stable" {
		t.Fatalf("persisted policy=%q", got.Policy)
	}
}

func TestManagerRejectsInvalidEditionAndPolicy(t *testing.T) {
	root := t.TempDir()
	path := writeEdition(t, root, "nightly")
	if _, err := New(Config{Version: "0.2.0", EditionPath: path, StateDir: root}); err == nil {
		t.Fatal("expected invalid edition to fail")
	}
	path = writeEdition(t, root, "development")
	manager, err := New(Config{Version: "0.2.0", EditionPath: path, StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.SetPolicy("nightly"); err == nil {
		t.Fatal("expected invalid policy to fail")
	}
}

func TestChangingChannelClearsOffersButCannotInterruptVerifiedDownloads(t *testing.T) {
	root := t.TempDir()
	manager, err := New(Config{Version: "0.3.5-dev.20260912.1", EditionPath: writeEdition(t, root, "development"), StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	manager.state = "available"
	target := &updater.PortableMigrationTarget{Version: "0.3.6-dev.20260913.1"}
	manager.status = updater.Status{LatestVersion: target.Version, PortableMigration: target}
	for _, state := range []string{"checking", "installed", "available", "up_to_date"} {
		manager.state = state
		want := state == "available" || state == "up_to_date"
		if got := manager.Status().PortableMigration; (got != nil) != want || got != nil && *got != *target {
			t.Fatalf("migration in %s = %+v", state, got)
		}
	}
	status, err := manager.SetPolicy("stable")
	if err != nil || status.Policy != "stable" || status.LatestVersion != "" || status.PortableMigration != nil || status.State != "idle" {
		t.Fatalf("stale offer: %#v, %v", status, err)
	}
	for _, state := range []string{"checking", "downloading", "ready", "applying"} {
		manager.state = state
		if _, err = manager.SetPolicy("development"); err == nil {
			t.Fatalf("switched during %s", state)
		}
		if manager.policy != "stable" {
			t.Fatal("changed saved policy")
		}
	}
}

func TestManagerSchedulesVerifiedUpdateAndReportsRelaunch(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "state")
	pending := updater.PendingUpdate{
		SchemaVersion: 1, Version: "0.2.0-dev.20260815.9", Channel: "development", Flavor: "offline",
		ZIPPath: filepath.Join(state, "updates", "downloads", "release.zip"), InstallDir: root,
		ExecutableName: "ChatECNU-Work.exe", State: "ready",
	}
	if err := updater.SavePending(state, pending); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Config{
		Version: "0.2.0-dev.20260815.8", EditionPath: writeEdition(t, root, "development"),
		StateDir: state, InstallDir: root, ExecutableName: "ChatECNU-Work.exe",
	})
	if err != nil {
		t.Fatal(err)
	}
	status, err := manager.ScheduleNextStart()
	if err != nil || !status.InstallOnNextStart || status.State != "ready" {
		t.Fatalf("scheduled status = %#v, %v", status, err)
	}

	health := filepath.Join(state, "updates", "transactions", "0.2.0-dev.20260815.9", "health.ok")
	relaunched, err := New(Config{
		Version: "0.2.0-dev.20260815.9", EditionPath: writeEdition(t, root, "development"),
		StateDir: filepath.Join(root, "fresh-state"), InstallDir: root, ExecutableName: "ChatECNU-Work.exe",
		UpdateHealthFile: health,
	})
	if err != nil {
		t.Fatal(err)
	}
	if status := relaunched.Status(); status.State != "installed" || status.RelaunchedVersion != "0.2.0-dev.20260815.9" {
		t.Fatalf("relaunched status = %#v", status)
	}
}

func TestSnapshotShowsDeltaVerificationAsADownloadStage(t *testing.T) {
	manager := &Manager{state: "downloading", download: updater.DownloadStatus{State: "verifying", CheckedFiles: 1, TotalFiles: 2}}
	if snapshot := manager.snapshotLocked(); snapshot.State != "downloading" || snapshot.DownloadStage != "verifying" || snapshot.CheckedFiles != 1 || snapshot.TotalFiles != 2 {
		t.Fatalf("verification is not visible: %#v", snapshot)
	}
	// A rejected delta goes back to downloading the complete package.
	manager.download = updater.DownloadStatus{State: "downloading", TotalBytes: 10}
	if snapshot := manager.snapshotLocked(); snapshot.DownloadStage != "" || snapshot.TotalFiles != 0 {
		t.Fatalf("fallback still shows verification: %#v", snapshot)
	}
}

func TestCheckFailureRecordsCheckOperationAndPolicyClearsIt(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "update.json")
	payload := `{"schemaVersion":1,"manifestBaseURL":"http://updates.example.test/releases","defaultPolicy":"stable","target":"windows-amd64","flavor":"offline"}`
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Config{Version: "0.4.0", EditionPath: path, StateDir: root})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Check(t.Context()); err == nil {
		t.Fatal("expected the non-HTTPS manifest base to fail")
	}
	snapshot := manager.Status()
	if snapshot.State != "error" || snapshot.FailedOperation != "check" || snapshot.Error == "" {
		t.Fatalf("check failure = %#v", snapshot)
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil || fields["failedOperation"] != "check" {
		t.Fatalf("snapshot JSON = %s, %v", encoded, err)
	}
	if _, err := manager.SetPolicy("development"); err != nil {
		t.Fatal(err)
	}
	cleared := manager.Status()
	if cleared.State != "idle" || cleared.FailedOperation != "" {
		t.Fatalf("policy change did not clear the failure: %#v", cleared)
	}
	clearedJSON, err := json.Marshal(cleared)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(clearedJSON, []byte("failedOperation")) {
		t.Fatalf("cleared snapshot retains failedOperation: %s", clearedJSON)
	}
}

func TestDownloadFailureRecordsDownloadOperation(t *testing.T) {
	root := t.TempDir()
	manager, err := New(Config{Version: "0.4.0", EditionPath: writeEdition(t, root, "stable"),
		StateDir: filepath.Join(root, "state"), InstallDir: root, ExecutableName: "EduWork.exe"})
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	manager.state = "available"
	manager.status = updater.Status{LatestVersion: "0.4.1", Artifact: updater.Artifact{
		FileName: "update.zip", Bytes: 1,
		SHA256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	}}
	manager.mu.Unlock()
	if _, err := manager.Download(t.Context()); err == nil {
		t.Fatal("expected the missing sidecar URL to fail")
	}
	snapshot := manager.Status()
	if snapshot.State != "error" || snapshot.FailedOperation != "download" || snapshot.Error == "" {
		t.Fatalf("download failure = %#v", snapshot)
	}
}

func TestPendingApplyFailureRecordsInstallOperation(t *testing.T) {
	root := t.TempDir()
	pending := updater.PendingUpdate{SchemaVersion: 1, Version: "0.4.1", Channel: "stable", State: "error",
		Error: "apply failed", ZIPPath: filepath.Join(root, "updates", "downloads", "release.zip"),
		InstallDir: root, ExecutableName: "EduWork.exe"}
	if err := updater.SavePending(root, pending); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Config{Version: "0.4.0", EditionPath: writeEdition(t, root, "stable"),
		StateDir: root, InstallDir: root, ExecutableName: "EduWork.exe"})
	if err != nil {
		t.Fatal(err)
	}
	snapshot := manager.Status()
	if snapshot.State != "error" || snapshot.FailedOperation != "install" || snapshot.Error != "apply failed" {
		t.Fatalf("pending install failure = %#v", snapshot)
	}
}
