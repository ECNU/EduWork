//go:build windows

package updater

import (
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"github.com/ecnu/chatecnu-work-dsh-desktop/internal/installguard"
	"golang.org/x/sys/windows"
)

var migrationDistribution = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,99}$`)
var migrationID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var migrationCacheEntry = regexp.MustCompile(`^installer-([1-9][0-9]{0,9})-[0-9A-Za-z]{6}$`)

type migrationIdentity struct {
	SchemaVersion     int    `json:"schemaVersion"`
	Shell             string `json:"shell"`
	DataLayout        string `json:"dataLayout"`
	Distribution      string `json:"distribution"`
	ProductName       string `json:"productName"`
	ProductVersion    string `json:"productVersion"`
	AppID             string `json:"appId"`
	PortableMigration bool   `json:"portableMigration"`
}

type migrationIntent struct {
	SchemaVersion    int    `json:"schemaVersion"`
	ID               string `json:"id"`
	Distribution     string `json:"distribution"`
	SourceRoot       string `json:"sourceRoot"`
	SourceVersion    string `json:"sourceVersion"`
	InstallerVersion string `json:"installerVersion"`
}

func readMigrationJSON(path string, result any) error {
	if err := requireMigrationPath(path); err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	const limit = 8 << 10
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return err
	}
	if len(data) > limit {
		return errors.New("invalid portable migration metadata size")
	}
	return json.Unmarshal(data, result)
}

func requireMigrationPath(path string) error {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	if !strings.EqualFold(canonical, filepath.Clean(path)) {
		return fmt.Errorf("portable migration path is not canonical: %s", filepath.Base(path))
	}
	return nil
}

func requireMigrationHandlePath(handle windows.Handle, expected string) error {
	buffer := make([]uint16, windows.MAX_PATH)
	for {
		length, err := windows.GetFinalPathNameByHandle(handle, &buffer[0], uint32(len(buffer)), 0)
		if err != nil {
			return err
		}
		if length >= uint32(len(buffer)) {
			buffer = make([]uint16, length+1)
			continue
		}
		path := windows.UTF16ToString(buffer[:length])
		if unc, ok := strings.CutPrefix(path, `\\?\UNC\`); ok {
			path = `\\` + unc
		} else {
			path = strings.TrimPrefix(path, `\\?\`)
		}
		if !strings.EqualFold(filepath.Clean(path), filepath.Clean(expected)) {
			return errors.New("opened portable migration installer does not match the cache path")
		}
		return nil
	}
}

func verifyMigrationInstaller(path, algorithm, digest string, bytes int64) (*os.File, error) {
	var checksum hash.Hash
	switch algorithm {
	case "sha256":
		checksum = sha256.New()
	case "sha512":
		checksum = sha512.New()
	default:
		return nil, errors.New("unsupported portable migration checksum")
	}
	if bytes <= 0 || bytes > 1<<31 || len(digest) != checksum.Size()*2 {
		return nil, errors.New("invalid portable migration installer metadata")
	}
	if err := requireMigrationPath(path); err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(handle), path)
	if err := requireMigrationHandlePath(handle, path); err != nil {
		file.Close()
		return nil, err
	}
	info, err := file.Stat()
	if err == nil && info.Mode().IsRegular() && info.Size() == bytes {
		var copied int64
		copied, err = io.Copy(checksum, io.LimitReader(file, bytes+1))
		if err == nil && copied == bytes && hex.EncodeToString(checksum.Sum(nil)) == digest {
			return file, nil
		}
	}
	file.Close()
	return nil, errors.New("portable migration installer does not match its verified size or checksum")
}

func migrationInstallerPath(cache, installer, product, version string) bool {
	relative, err := filepath.Rel(cache, installer)
	if err != nil {
		return false
	}
	parts := strings.Split(relative, string(filepath.Separator))
	return len(parts) == 2 && strings.HasPrefix(parts[0], "installer-") && parts[1] == product+"-Setup-"+version+"-x64.exe"
}

func installedMigrationExecutable(local, distribution, minimum string) (string, error) {
	match, err := resolveInstalledMigrationWithReader(local, distribution, minimum, readHKCUInstalledRegistration)
	if err != nil {
		return "", err
	}
	return match.Executable, nil
}

func startInstalledMigration(executable string) error {
	command := exec.Command(executable)
	command.Dir = filepath.Dir(executable)
	configureMigrationAppCommand(command)
	if err := command.Start(); err != nil {
		return err
	}
	_ = command.Process.Release()
	return nil
}

func readMatchingMigrationIntent(path, root, intentID string, desktop migrationIdentity) (migrationIntent, error) {
	var intent migrationIntent
	if err := readMigrationJSON(path, &intent); err != nil {
		return intent, err
	}
	comparison, err := CompareVersions(intent.InstallerVersion, intent.SourceVersion)
	if err != nil || comparison < 0 || intent.SchemaVersion != 1 || intent.ID != intentID || intent.Distribution != desktop.Distribution || !strings.EqualFold(intent.SourceRoot, root) {
		return intent, errors.New("portable migration intent no longer matches this source")
	}
	return intent, nil
}

func RunPortableMigration(args []string) (result error) {
	if len(args) > 0 && args[0] == "confirm-install" {
		return confirmInstallerMigration(args[1:])
	}
	options := flag.NewFlagSet("portable-migration", flag.ContinueOnError)
	mode := options.String("mode", "", "")
	distribution := options.String("distribution", "", "")
	parent := options.Int("parent-pid", 0, "")
	installer := options.String("installer", "", "")
	bytes := options.Int64("bytes", 0, "")
	algorithm := options.String("algorithm", "", "")
	digest := options.String("digest", "", "")
	intent := options.String("intent", "", "")
	worker := options.Bool("worker", false, "")
	if err := options.Parse(args); err != nil {
		return err
	}
	needIntent := (*mode != "redirect" && *mode != "cleanup" && *mode != "locate") || *intent != ""
	detached := *mode == "install" || *mode == "redirect"
	if options.NArg() != 0 || (!detached && *mode != "probe" && *mode != "withdraw" && *mode != "cleanup" && *mode != "locate") || (!detached && *worker) ||
		!migrationDistribution.MatchString(*distribution) || (needIntent && !migrationID.MatchString(*intent)) ||
		*parent <= 0 || *parent > 1<<31-1 || os.Getenv("EDUWORK_DESKTOP_TEST_DATA_ROOT") != "" {
		return errors.New("invalid portable migration arguments")
	}
	if *worker {
		defer func() { showMigrationWorkerError(result) }()
		if err := waitForProcessExit(*parent, 30*time.Second); err != nil {
			return err
		}
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	root := filepath.Dir(filepath.Dir(filepath.Dir(self)))
	local := os.Getenv("LOCALAPPDATA")
	if !filepath.IsAbs(local) || (*mode == "install" && !filepath.IsAbs(*installer)) || !strings.EqualFold(self, filepath.Join(root, "resources", "update", "EduWork-Updater.exe")) {
		return errors.New("invalid portable migration roots")
	}
	var desktop migrationIdentity
	if err := readMigrationJSON(filepath.Join(root, "resources", "app", "eduwork.desktop.json"), &desktop); err != nil {
		return err
	}
	if desktop.SchemaVersion != 1 || desktop.Shell != "electron" || desktop.DataLayout != "" || desktop.Distribution != *distribution || !desktop.PortableMigration {
		return errors.New("portable migration is disabled for this package")
	}
	directory := filepath.Join(local, "EduWork")
	cache := filepath.Join(directory, *distribution+".portable-installers")
	intentPath := filepath.Join(directory, *distribution+".portable-migration.json")
	if *mode == "locate" {
		return writeLocateResult(resolveInstalledLocation(local, *distribution, readHKCUInstalledRegistration))
	}
	if *mode == "cleanup" {
		return cleanMigrationInstallerCache(cache, intentPath)
	}
	if *mode == "withdraw" {
		release, err := installguard.Acquire(cache)
		if err != nil {
			return err
		}
		defer release()
		if _, err := readMatchingMigrationIntent(intentPath, root, *intent, desktop); err != nil {
			return err
		}
		return os.Remove(intentPath)
	}
	if *mode == "probe" || *mode == "redirect" {
		minimum := ""
		if *intent != "" {
			row, err := readMatchingMigrationIntent(intentPath, root, *intent, desktop)
			if err != nil {
				return err
			}
			minimum = row.InstallerVersion
		}
		executable, err := installedMigrationExecutable(local, *distribution, minimum)
		if err != nil || *mode == "probe" {
			return err
		}
		if *worker {
			return redirectInstalledMigration(executable, *intent, startInstalledMigration, showPortableRedirectHint)
		}
	}
	if !*worker {
		command := exec.Command(self, append(append([]string{"portable-migration"}, args...), "--worker")...)
		configureDetachedHelperCommand(command)
		if err := command.Start(); err != nil {
			return err
		}
		_ = command.Process.Release()
		return nil
	}
	return runMigrationInstaller(cache, intentPath, local, root, desktop, *intent, *installer, *algorithm, *digest, *bytes)
}

// The worker waits for the old desktop to exit. Start the installed app first
// so the hint never holds up launch. A pending import has its own recovery UI.
func redirectInstalledMigration(executable, intent string, start func(string) error, hint func()) error {
	if err := start(executable); err != nil {
		return err
	}
	if intent == "" {
		hint()
	}
	return nil
}

func showPortableRedirectHint() {
	// A non-activating, click-through status window owned by the old helper.
	// No shell registration or IPC with the newly launched app is required.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user := windows.NewLazySystemDLL("user32.dll")
	var work windows.Rect
	const spiGetWorkArea = 0x30
	const width, height, gap = 480, 54, 16
	if ok, _, _ := user.NewProc("SystemParametersInfoW").Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&work)), 0); ok == 0 ||
		work.Right-work.Left < width+gap || work.Bottom-work.Top < height+gap {
		return
	}
	const exStyle = 0x08000000 | 0x00080000 | 0x80 | 0x20 // NOACTIVATE, LAYERED, TOOLWINDOW, TRANSPARENT
	const style = 0x80000000 | 0x00800000 | 0x200 | 0x1   // POPUP, BORDER, SS_CENTERIMAGE, SS_CENTER
	class := windows.StringToUTF16Ptr("STATIC")
	text := windows.StringToUTF16Ptr("正在从旧入口打开标准安装版。下次请从桌面或开始菜单启动。")
	window, _, _ := user.NewProc("CreateWindowExW").Call(exStyle, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(text)), style,
		uintptr(work.Right-width-gap), uintptr(work.Bottom-height-gap), width, height, 0, 0, 0, 0)
	if window == 0 {
		return
	}
	defer user.NewProc("DestroyWindow").Call(window)
	if ok, _, _ := user.NewProc("SetLayeredWindowAttributes").Call(window, 0, 248, 2); ok == 0 {
		return
	}
	font, _, _ := windows.NewLazySystemDLL("gdi32.dll").NewProc("GetStockObject").Call(17) // DEFAULT_GUI_FONT
	user.NewProc("SendMessageW").Call(window, 0x30, font, 0)                               // WM_SETFONT
	const showInactive = 0x40 | 0x10 | 0x2 | 0x1                                           // SHOWWINDOW, NOACTIVATE, NOMOVE, NOSIZE
	if ok, _, _ := user.NewProc("SetWindowPos").Call(window, ^uintptr(0), 0, 0, 0, 0, showInactive); ok != 0 {
		user.NewProc("UpdateWindow").Call(window)
		time.Sleep(2 * time.Second)
	}
}

func showMigrationWorkerError(err error) {
	if err != nil {
		message := windows.StringToUTF16Ptr("未能打开 EduWork 安装版。旧数据未修改，请重新打开旧客户端核对。\n\n" + err.Error())
		caption := windows.StringToUTF16Ptr("EduWork 迁移未完成")
		windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(caption)), 0x10)
	}
}

func cleanMigrationInstallerCache(cache, intentPath string) error {
	if err := requireMigrationPath(cache); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	release, err := installguard.Acquire(cache)
	if err != nil {
		return err
	}
	defer release()
	if _, err := os.Lstat(intentPath); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	root, err := os.OpenRoot(cache)
	if err != nil {
		return err
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	var failures error
	for _, entry := range entries {
		match := migrationCacheEntry.FindStringSubmatch(entry.Name())
		if !entry.IsDir() || match == nil || requireMigrationPath(filepath.Join(cache, entry.Name())) != nil {
			continue
		}
		pid, err := strconv.ParseInt(match[1], 10, 32)
		if err == nil && waitForProcessExit(int(pid), 0) == nil {
			failures = errors.Join(failures, root.RemoveAll(entry.Name()))
		}
	}
	return failures
}

func runMigrationInstaller(cache, intentPath, local, root string, desktop migrationIdentity, intentID, installer, algorithm, digest string, bytes int64) error {
	return runMigrationInstallerWithDeps(cache, intentPath, local, root, desktop, intentID, installer, algorithm, digest, bytes,
		readHKCUInstalledRegistration, startInstalledMigration, func(installerPath string, file *os.File) error {
			command := exec.Command(installerPath, "--updated", "--force-run", "--eduwork-portable-migration")
			command.Dir = filepath.Dir(installerPath)
			configureMigrationAppCommand(command)
			err := command.Start()
			file.Close()
			if err != nil {
				return err
			}
			return command.Wait()
		})
}

func runMigrationInstallerWithDeps(
	cache, intentPath, local, root string,
	desktop migrationIdentity,
	intentID, installer, algorithm, digest string,
	bytes int64,
	reader installedRegistryReader,
	startInstalled func(string) error,
	runSetup func(string, *os.File) error,
) error {
	release, err := installguard.Acquire(cache)
	if err != nil {
		return err
	}
	defer release()
	intent, err := readMatchingMigrationIntent(intentPath, root, intentID, desktop)
	if err != nil {
		return err
	}
	if intent.SourceVersion != desktop.ProductVersion || !migrationInstallerPath(cache, installer, desktop.ProductName, intent.InstallerVersion) {
		return errors.New("installer does not match portable migration intent")
	}
	if err := requireMigrationPath(installer); err != nil {
		return err
	}
	defer func() {
		_ = os.Remove(installer)
		_ = os.Remove(filepath.Dir(installer))
	}()
	match, matchErr := resolveInstalledMigrationWithReader(local, desktop.Distribution, intent.InstallerVersion, reader)
	switch match.Status {
	case installedStatusFound:
		if matchErr != nil {
			return matchErr
		}
		return startInstalled(match.Executable)
	case installedStatusNotInstalled, installedStatusNeedsUpdate:
		file, err := verifyMigrationInstaller(installer, algorithm, digest, bytes)
		if err != nil {
			return err
		}
		return runSetup(installer, file)
	default:
		if matchErr != nil {
			return matchErr
		}
		return errInstalledRegistrationCorrupt
	}
}

func configureMigrationAppCommand(command *exec.Cmd) {
	configureDetachedAppCommand(command)
	filtered := command.Env[:0]
	for _, entry := range command.Env {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "DSH_HOME", "DSH_DESKTOP_DIAGNOSTIC_FILE", "EDUWORK_CONFIG_FILE", "EDUWORK_APPROVED_MIGRATION_SHA256":
		default:
			filtered = append(filtered, entry)
		}
	}
	command.Env = filtered
}
