//go:build windows

package updater

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Setup extracts its own updater before installing any application files.
// The original portable helper still owns the cache guard, including on older
// releases which do not pass an intent ID to Setup. Do not reacquire it here.
func confirmInstallerMigration(args []string) error {
	if len(args) != 3 || os.Getenv("EDUWORK_DESKTOP_TEST_DATA_ROOT") != "" {
		return errors.New("invalid installer confirmation arguments")
	}
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return err
	}
	result, err := decideInstallerMigration(local, args[0], args[1], args[2], askInstallerMigration)
	if err != nil {
		return err
	}
	_, err = fmt.Fprint(os.Stdout, result)
	return err
}

func askInstallerMigration(sameVersion bool) (bool, error) {
	title := "升级到标准安装版？"
	if sameVersion {
		title = "切换到标准安装版？"
	}
	message := "将迁移会话、附件、设置和登录凭据，保留原便携目录。安装版已有数据时会另行询问，不会自动合并。\n\n" +
		"安装后请从桌面或开始菜单打开。取消后仍可从原入口使用便携版。"
	answer, err := windows.MessageBox(0, windows.StringToUTF16Ptr(message), windows.StringToUTF16Ptr(title),
		windows.MB_OKCANCEL|windows.MB_DEFBUTTON2|windows.MB_SETFOREGROUND|windows.MB_ICONINFORMATION)
	if err != nil {
		return false, err
	}
	return answer == 1, nil // IDOK. Escape and closing the dialog both cancel.
}

func decideInstallerMigration(local, distribution, version, installer string, ask func(bool) (bool, error)) (string, error) {
	if !migrationDistribution.MatchString(distribution) || !filepath.IsAbs(local) || !filepath.IsAbs(installer) {
		return "", errors.New("invalid installation identity")
	}
	dir := filepath.Join(local, "EduWork")
	path := filepath.Join(dir, distribution+".portable-migration.json")
	if err := requireMigrationPath(path); err != nil {
		return "", err
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	// Pin the exact file across the decision. Never delete by pathname, follow
	// a reparse point, or run a program named by this user-writable record.
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.DELETE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return "", err
	}
	file := os.NewFile(uintptr(h), path)
	defer file.Close()
	if err := requireMigrationHandlePath(h, path); err != nil {
		return "", err
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil || info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 || info.NumberOfLinks != 1 {
		return "", errors.New("invalid migration intent file")
	}
	var intent struct {
		migrationIntent
		CreatedAt time.Time `json:"createdAt"`
	}
	raw, err := io.ReadAll(io.LimitReader(file, 8193))
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err != nil || len(raw) > 8192 || !json.Valid(raw) || decoder.Decode(&intent) != nil || intent.CreatedAt.IsZero() || intent.SchemaVersion != 1 ||
		!migrationID.MatchString(intent.ID) || intent.Distribution != distribution || intent.InstallerVersion != version || !filepath.IsAbs(intent.SourceRoot) {
		return "", errors.New("invalid migration intent")
	}
	comparison, err := CompareVersions(version, intent.SourceVersion)
	if err != nil || comparison < 0 {
		return "", errors.New("invalid migration version")
	}
	var desktop migrationIdentity
	if err := readMigrationJSON(filepath.Join(intent.SourceRoot, "resources", "app", "eduwork.desktop.json"), &desktop); err != nil {
		return "", err
	}
	if !migrationCacheEntry.MatchString(filepath.Base(filepath.Dir(installer))) || requireMigrationPath(installer) != nil ||
		desktop.SchemaVersion != 1 || desktop.Shell != "electron" || desktop.DataLayout != "" || !desktop.PortableMigration ||
		desktop.Distribution != distribution || desktop.ProductVersion != intent.SourceVersion || desktop.ProductName == "" ||
		!migrationInstallerPath(filepath.Join(dir, distribution+".portable-installers"), installer, desktop.ProductName, version) {
		return "", errors.New("installer does not match portable source")
	}
	// The installed application publishes its claim before reading the intent.
	// Its read cannot succeed while we hold this exclusive handle.
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), distribution+".migration-"+intent.ID+"-") {
			return "", errors.New("migration is already in use")
		}
	}
	approved, err := ask(comparison == 0)
	if err != nil {
		return "", err
	}
	if approved {
		return fmt.Sprintf("%x", sha256.Sum256(raw)), nil
	}
	remove := uint32(1)
	if err := windows.SetFileInformationByHandle(h, windows.FileDispositionInfo, (*byte)(unsafe.Pointer(&remove)), 4); err != nil {
		return "", err
	}
	return "cancelled", nil
}
