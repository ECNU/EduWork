package updater

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestVoluntaryMigrationDoesNotDivertGitHubUpdates(t *testing.T) {
	const version = "0.4.16-dev.20261213.1"
	const file = "EduWork-Setup-" + version + "-x64.exe"
	digest := strings.Repeat("a", 64)
	installer := githubAsset{Name: file, Size: 123, Digest: "sha256:" + digest, State: "uploaded", URL: githubAssetURL("ECNU/EduWork", version, file)}
	for _, current := range []string{"0.4.15", "0.4.16-dev.20261212.1", version} {
		config, manifest, _, _ := githubVersionFixture(t, []byte("portable zip"), version, installer)
		config.CurrentVersion = current
		manifest.PortableMigrationSameVersion = &PortableMigrationTarget{FileName: file, Bytes: installer.Size, SHA256: digest}
		status, err := CheckBest(t.Context(), config, []string{"development"})
		if err != nil || status.Artifact.FileName != manifest.Artifacts[0].FileName {
			t.Fatalf("%s: ZIP lost: %+v %v", current, status, err)
		}
		if current != version {
			if status.State != "available" || status.PortableMigration != nil {
				t.Fatalf("%s diverted: %+v", current, status)
			}
		} else if status.State != "up_to_date" || status.PortableMigration == nil || status.PortableMigration.URL != installer.URL {
			t.Fatalf("same version: %+v", status)
		}
	}
}

func TestVoluntaryMigrationOnlyForExactStaticFeedVersion(t *testing.T) {
	const version = "0.4.16-dev.20261213.1"
	const file = "EduWork-Setup-" + version + "-x64.exe"
	digest := strings.Repeat("f", 64)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"schemaVersion":1,"distribution":"eduwork","channel":"development","version":%q,"target":"windows-amd64","artifacts":[{"flavor":"offline","fileName":"electron.zip","bytes":12,"sha256":%q,"url":%q}],"portableMigrationSameVersion":{"fileName":%q,"bytes":123,"sha256":%q}}`, version, digest, "https://"+r.Host+"/releases/development/"+version+"/electron.zip", file, digest)
	}))
	defer server.Close()
	for _, current := range []string{"0.4.15", "0.4.16-dev.20261212.1", version} {
		config := Config{ManifestBaseURL: server.URL + "/releases", CurrentVersion: current, Target: "windows-amd64", Flavor: "offline", Distribution: "eduwork", HTTPClient: server.Client()}
		status, err := CheckBest(t.Context(), config, []string{"development"})
		if err != nil || status.Artifact.FileName != "electron.zip" {
			t.Fatalf("%s: ZIP lost: %+v %v", current, status, err)
		}
		if current != version {
			if status.State != "available" || status.PortableMigration != nil {
				t.Fatalf("%s diverted: %+v", current, status)
			}
		} else if status.State != "up_to_date" || status.PortableMigration == nil || status.PortableMigration.URL != config.ManifestBaseURL+"/development/"+file {
			t.Fatalf("same version: %+v", status)
		}
	}
}

func TestVoluntaryMigrationMalformedOrMixedAuthorizationKeepsZIP(t *testing.T) {
	target := `{"fileName":"EduWork-Setup-0.4.16-x64.exe","bytes":123,"sha256":"` + strings.Repeat("f", 64) + `"}`
	for _, policy := range []string{
		`"portableMigrationSameVersion":42`,
		`"portableMigrationSameVersion":` + target + `,"portableMigration":` + target,
		`"portableMigrationSameVersion":null,"portableMigration":` + target,
		`"portableMigrationSameVersion":` + target + `,"portableMigration":"invalid"`,
	} {
		var m Manifest
		if err := json.Unmarshal([]byte(`{"version":"0.4.16","artifacts":[{"fileName":"portable.zip"}],`+policy+`}`), &m); err != nil {
			t.Fatal(err)
		}
		if len(m.Artifacts) != 1 || m.Artifacts[0].FileName != "portable.zip" || m.migrationTarget("EduWork", "github", "0.4.16") != nil {
			t.Fatalf("unsafe policy: %s", policy)
		}
	}
}
