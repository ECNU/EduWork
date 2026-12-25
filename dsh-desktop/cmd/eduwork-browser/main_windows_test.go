package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestStartupInfoLayoutMatchesWindows(t *testing.T) {
	if unsafe.Sizeof(startupInfoW{}) != unsafe.Sizeof(windows.StartupInfo{}) {
		t.Fatalf("startupInfoW size=%d, want %d", unsafe.Sizeof(startupInfoW{}), unsafe.Sizeof(windows.StartupInfo{}))
	}
}

func TestStripFirstArgAndFilterEnvironment(t *testing.T) {
	got := buildCommandLine(`C:\Program Files\EduWork\EduWork-Electron.exe`, `"C:\tmp\EduWork-Browser.exe" --remote-debugging-pipe --user-data-dir="C:\My Data\p"`)
	want := `"C:\Program Files\EduWork\EduWork-Electron.exe" --remote-debugging-pipe --user-data-dir="C:\My Data\p"`
	if got != want {
		t.Fatalf("buildCommandLine() = %q, want %q", got, want)
	}
	env := filterEnvironment([]string{"PATH=C:\\Windows", "ELECTRON_RUN_AS_NODE=1", "electron_run_as_node=1", "KEEP=yes", "=C:=C:\\"})
	for _, entry := range env {
		if strings.HasPrefix(strings.ToUpper(entry), "ELECTRON_RUN_AS_NODE=") {
			t.Fatalf("ELECTRON_RUN_AS_NODE survived filtering: %q", entry)
		}
	}
	if len(env) != 3 {
		t.Fatalf("expected 3 surviving entries, got %v", env)
	}
}

func TestBrowserLauncherStripsNodeModeAndForwardsPlaywrightPipes(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	root := t.TempDir()
	runtimeDir := filepath.Join(root, "resources", "runtime")
	if err := os.MkdirAll(runtimeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Copy node.exe as synthetic EduWork-Electron.exe so we can execute JS and
	// verify env stripping + fd 3/4 pipe forwarding identically to Playwright.
	targetExe := filepath.Join(root, "EduWork-Electron.exe")
	nodeBytes, err := os.ReadFile(nodePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(targetExe, nodeBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	launcherExe := filepath.Join(runtimeDir, "EduWork-Browser.exe")
	build := exec.Command("go", "build", "-ldflags", "-s -w -H windowsgui", "-o", launcherExe, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, out)
	}

	// Child script mimics automation-browser.mjs pipeTransport (fd 3 in, fd 4 out).
	childScript := filepath.Join(root, "child.mjs")
	if err := os.WriteFile(childScript, []byte(`
import { Socket } from 'node:net'
const input = new Socket({ fd: 3, readable: true, writable: false })
const output = new Socket({ fd: 4, readable: false, writable: true })
let buf = ''
input.setEncoding('utf8')
input.on('data', chunk => {
  buf += chunk
  const end = buf.indexOf('\0')
  if (end < 0) return
  const msg = JSON.parse(buf.slice(0, end))
  output.end(JSON.stringify({
    echo: msg.ping,
    runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    argv: process.argv.slice(2),
  }) + '\0', () => process.exit(7))
})
`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Parent driver spawns EduWork-Browser.exe with ELECTRON_RUN_AS_NODE=1 and
	// exact Playwright 5-fd stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'].
	driverScript := filepath.Join(root, "driver.mjs")
	if err := os.WriteFile(driverScript, []byte(`
import { spawn } from 'node:child_process'
const child = spawn(process.argv[2], [process.argv[3], '--flag=hello world', '--quoted="a b"'], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  windowsHide: true,
})
let reply = ''
child.stdio[4].setEncoding('utf8')
child.stdio[4].on('data', chunk => { reply += chunk })
child.stdio[3].end(JSON.stringify({ ping: 'cdp-ok' }) + '\0')
const code = await new Promise((resolve, reject) => {
  child.on('error', reject)
  child.on('close', resolve)
})
const end = reply.indexOf('\0')
if (end < 0) {
  console.error('missing NUL reply:', JSON.stringify(reply))
  process.exit(2)
}
console.log(JSON.stringify({ code, payload: JSON.parse(reply.slice(0, end)) }))
`), 0o644); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(nodePath, driverScript, launcherExe, childScript)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("driver failed: %v\nstdout=%s\nstderr=%s", err, stdout.String(), stderr.String())
	}
	var got struct {
		Code    int `json:"code"`
		Payload struct {
			Echo      string   `json:"echo"`
			RunAsNode *string  `json:"runAsNode"`
			Argv      []string `json:"argv"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &got); err != nil {
		t.Fatalf("invalid json: %v (%s)", err, stdout.String())
	}
	if got.Code != 7 {
		t.Fatalf("exit code = %d, want 7", got.Code)
	}
	if got.Payload.Echo != "cdp-ok" {
		t.Fatalf("pipe echo = %q, want cdp-ok", got.Payload.Echo)
	}
	if got.Payload.RunAsNode != nil {
		t.Fatalf("ELECTRON_RUN_AS_NODE leaked into browser child: %q", *got.Payload.RunAsNode)
	}
	if len(got.Payload.Argv) != 2 || got.Payload.Argv[0] != "--flag=hello world" {
		t.Fatalf("unexpected argv: %#v", got.Payload.Argv)
	}
	_ = io.EOF
}

func TestBrowserLauncherJobTerminatesChildOnLauncherKill(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	root := t.TempDir()
	runtimeDir := filepath.Join(root, "resources", "runtime")
	if err := os.MkdirAll(runtimeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	targetExe := filepath.Join(root, "EduWork-Electron.exe")
	nodeBytes, err := os.ReadFile(nodePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(targetExe, nodeBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	launcherExe := filepath.Join(runtimeDir, "EduWork-Browser.exe")
	build := exec.Command("go", "build", "-ldflags", "-s -w -H windowsgui", "-o", launcherExe, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, out)
	}
	pidFile := filepath.Join(root, "child.pid")
	childScript := filepath.Join(root, "sleep.mjs")
	if err := os.WriteFile(childScript, []byte(`
import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], String(process.pid))
setInterval(() => {}, 60000)
`), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(launcherExe, childScript, pidFile)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var childPid uint32
	for i := 0; i < 100; i++ {
		if raw, err := os.ReadFile(pidFile); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			for _, b := range bytes.TrimSpace(raw) {
				childPid = childPid*10 + uint32(b-'0')
			}
			break
		}
		windows.SleepEx(50, false)
	}
	if childPid == 0 {
		_ = cmd.Process.Kill()
		t.Fatal("child did not write its PID")
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, childPid)
	if err != nil {
		_ = cmd.Process.Kill()
		t.Fatalf("OpenProcess(%d) failed: %v", childPid, err)
	}
	defer windows.CloseHandle(handle)

	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	event, err := windows.WaitForSingleObject(handle, 5000)
	if err != nil || event != windows.WAIT_OBJECT_0 {
		t.Fatalf("child PID %d survived launcher termination (event=%v, err=%v)", childPid, event, err)
	}
}
