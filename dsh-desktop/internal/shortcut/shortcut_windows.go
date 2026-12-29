// Package shortcut maintains Windows Shell links on a COM thread initialized by the caller.
package shortcut

import (
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	goole "github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

// IShellLinkW and IPersistFile ABI from the Windows SDK's ShObjIdl_core.h
// and ObjIdl.h. WScript.Shell cannot represent paths outside the system code page.
type shellLinkVTable struct {
	goole.IUnknownVtbl
	GetPath, GetIDList, SetIDList            uintptr
	GetDescription, SetDescription           uintptr
	GetWorkingDirectory, SetWorkingDirectory uintptr
	GetArguments, SetArguments               uintptr
	GetHotkey, SetHotkey                     uintptr
	GetShowCmd, SetShowCmd                   uintptr
	GetIconLocation, SetIconLocation         uintptr
	SetRelativePath, Resolve, SetPath        uintptr
}
type persistFileVTable struct {
	goole.IUnknownVtbl
	GetClassID, IsDirty, Load, Save, SaveCompleted, GetCurFile uintptr
}

var shellLinkClass = goole.NewGUID("{00021401-0000-0000-C000-000000000046}")
var shellLinkInterface = goole.NewGUID("{000214F9-0000-0000-C000-000000000046}")
var persistFileInterface = goole.NewGUID("{0000010B-0000-0000-C000-000000000046}")

func shortcutResult(operation string, result uintptr) error {
	if int32(result) < 0 {
		return fmt.Errorf("%s: %w", operation, goole.NewError(result))
	}
	return nil
}

// CreateDesktop creates the requested portable desktop shortcut.
func CreateDesktop(target, product string) error {
	desktop, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0)
	if err != nil {
		return err
	}
	return create(filepath.Join(desktop, product+".lnk"), target, product)
}

func create(path, target, product string) error {
	target, err := filepath.EvalSymlinks(target)
	if err != nil {
		return err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return err
	}
	path = filepath.Join(parent, filepath.Base(path))
	link, err := newLink(path)
	if err != nil {
		return err
	}
	defer link.close()
	if err := link.setTarget(target, product); err != nil {
		return err
	}
	return link.save()
}

// IsImported recognizes only links created by addShortcut, not links retargeted
// during import. The uninstaller calls this after the executable is gone.
func IsImported(path, exe string) bool {
	link, err := newLink(path)
	if err != nil {
		return false
	}
	defer link.close()
	before, ok := singleLinkID(link.name)
	if !ok {
		return false
	}
	target, err := link.loadTarget()
	if err != nil || !strings.EqualFold(target, exe) {
		return false
	}
	product := strings.TrimSuffix(strings.TrimSuffix(filepath.Base(path), ".lnk"), "（标准安装版）")
	methods := (*shellLinkVTable)(unsafe.Pointer(link.object.RawVTable))
	for method, want := range map[uintptr]string{methods.GetDescription: "打开 " + product + "（标准安装版）", methods.GetArguments: ""} {
		var buf [1024]uint16
		result, _, _ := syscall.SyscallN(method, uintptr(unsafe.Pointer(link.object)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if result != 0 || windows.UTF16ToString(buf[:]) != want {
			return false
		}
	}
	after, ok := singleLinkID(link.name)
	return ok && before == after
}

// Relocate updates only regular, unshared links pointing at previousExe.
// Load the original link to retain its arguments, description and other user settings.
func Relocate(path, previousExe, target string) (bool, error) {
	link, err := newLink(path)
	if err != nil {
		return false, err
	}
	defer link.close()
	before, ok := singleLinkID(link.name)
	if !ok {
		return false, nil
	}
	current, err := link.loadTarget()
	if err != nil {
		return false, err
	}
	if !strings.EqualFold(filepath.Clean(current), previousExe) {
		return false, nil
	}
	if err := link.setTarget(target, ""); err != nil {
		return false, err
	}
	if after, ok := singleLinkID(link.name); !ok || before != after {
		return false, fmt.Errorf("shortcut file identity changed before save")
	}
	if err := link.save(); err != nil {
		return false, err
	}
	return true, nil
}

type shellLink struct {
	object  *goole.IUnknown
	persist *goole.IDispatch
	name    *uint16
}

func newLink(path string) (*shellLink, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	object, err := goole.CreateInstance(shellLinkClass, shellLinkInterface)
	if err != nil {
		return nil, err
	}
	persist, err := object.QueryInterface(persistFileInterface)
	if err != nil {
		object.Release()
		return nil, err
	}
	return &shellLink{object, persist, name}, nil
}

func (l *shellLink) close() {
	l.persist.Release()
	l.object.Release()
}

func (l *shellLink) loadTarget() (string, error) {
	persistence := (*persistFileVTable)(unsafe.Pointer(l.persist.RawVTable))
	result, _, _ := syscall.SyscallN(persistence.Load, uintptr(unsafe.Pointer(l.persist)), uintptr(unsafe.Pointer(l.name)), 0)
	if err := shortcutResult("load shortcut", result); err != nil {
		return "", err
	}
	methods := (*shellLinkVTable)(unsafe.Pointer(l.object.RawVTable))
	// SLGP_RAWPATH reads the stored target without resolving the already removed executable.
	buffer := make([]uint16, 32768)
	result, _, _ = syscall.SyscallN(methods.GetPath, uintptr(unsafe.Pointer(l.object)), uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)), 0, 4)
	if err := shortcutResult("read shortcut target", result); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buffer), nil
}

func (l *shellLink) setTarget(target, description string) error {
	object := l.object
	exe := filepath.Join(target, "EduWork-Electron.exe")
	methods := (*shellLinkVTable)(unsafe.Pointer(object.RawVTable))
	for _, property := range []struct {
		name   string
		method uintptr
		value  string
	}{
		{"target", methods.SetPath, exe},
		{"working directory", methods.SetWorkingDirectory, target},
		{"description", methods.SetDescription, description},
	} {
		if property.value == "" {
			continue
		}
		value, err := windows.UTF16PtrFromString(property.value)
		if err != nil {
			return err
		}
		result, _, _ := syscall.SyscallN(property.method, uintptr(unsafe.Pointer(object)), uintptr(unsafe.Pointer(value)))
		if err := shortcutResult("set shortcut "+property.name, result); err != nil {
			return err
		}
	}
	icon, err := windows.UTF16PtrFromString(exe)
	if err != nil {
		return err
	}
	result, _, _ := syscall.SyscallN(methods.SetIconLocation, uintptr(unsafe.Pointer(object)), uintptr(unsafe.Pointer(icon)), 0)
	return shortcutResult("set shortcut icon", result)
}

func (l *shellLink) save() error {
	persist, name := l.persist, l.name
	persistence := (*persistFileVTable)(unsafe.Pointer(persist.RawVTable))
	result, _, _ := syscall.SyscallN(persistence.Save, uintptr(unsafe.Pointer(persist)), uintptr(unsafe.Pointer(name)), 1)
	return shortcutResult("save shortcut", result)
}

type fileID struct{ volume, high, low uint32 }

func singleLinkID(ptr *uint16) (id fileID, ok bool) {
	const reject = windows.FILE_ATTRIBUTE_DIRECTORY | windows.FILE_ATTRIBUTE_REPARSE_POINT
	if attrs, err := windows.GetFileAttributes(ptr); err != nil || attrs&reject != 0 {
		return id, false
	}
	h, err := windows.CreateFile(ptr, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return id, false
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil || info.FileAttributes&reject != 0 || info.NumberOfLinks != 1 {
		return id, false
	}
	return fileID{info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow}, true
}
