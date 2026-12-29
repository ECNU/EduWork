package shortcut

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"unsafe"

	goole "github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

func TestShortcutUnicodeTarget(t *testing.T) {
	for _, mode := range []string{"long", "short"} {
		t.Run(mode, func(t *testing.T) {
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			if err := goole.CoInitializeEx(0, goole.COINIT_APARTMENTTHREADED); err != nil {
				t.Fatal(err)
			}
			defer goole.CoUninitialize()
			root := t.TempDir()
			if mode == "short" {
				wide, _ := windows.UTF16PtrFromString(root)
				buffer := make([]uint16, 32768)
				n, err := windows.GetShortPathName(wide, &buffer[0], uint32(len(buffer)))
				if err != nil || n == 0 || n >= uint32(len(buffer)) {
					t.Fatalf("short path: %d (%v)", n, err)
				}
				root = windows.UTF16ToString(buffer[:n])
			}
			target := filepath.Join(root, "安装 目录")
			if err := os.Mkdir(target, 0700); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "测试快捷方式.lnk")
			if err := create(path, target, "EduWork"); err != nil {
				t.Fatal(err)
			}
			canonical, err := filepath.EvalSymlinks(target)
			if err != nil {
				t.Fatal(err)
			}

			checkShortcut(t, path, canonical)
			next := filepath.Join(filepath.Dir(canonical), "移动目录 EduWork 🏫")
			if err := os.Mkdir(next, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(canonical); err != nil {
				t.Fatal(err)
			}
			changed, err := Relocate(path, filepath.Join(canonical, "EduWork-Electron.exe"), next)
			if err != nil || !changed {
				t.Fatalf("relocate: changed=%t err=%v", changed, err)
			}
			checkShortcut(t, path, next)
		})
	}
}

func TestImportedShortcutOwnership(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := goole.CoInitializeEx(0, goole.COINIT_APARTMENTTHREADED); err != nil {
		t.Fatal(err)
	}
	defer goole.CoUninitialize()
	// create stores a canonical target even when TEMP uses an 8.3 alias.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old, next := filepath.Join(root, "旧目录"), filepath.Join(root, "新 位置")
	for _, dir := range []string{old, next} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	exe := filepath.Join(old, "EduWork-Electron.exe")
	for _, name := range []string{"EduWork.lnk", "EduWork（标准安装版）.lnk"} {
		path := filepath.Join(root, name)
		if err := create(path, old, "EduWork"); err != nil {
			t.Fatal(err)
		}
		if IsImported(path, exe) {
			t.Fatal("user shortcut accepted")
		}
		if err := create(path, old, "打开 EduWork（标准安装版）"); err != nil {
			t.Fatal(err)
		}
		if !IsImported(path, exe) {
			t.Fatal("imported shortcut not recognized")
		}
		if ok, err := Relocate(path, exe, next); err != nil || !ok {
			t.Fatalf("relocation: %t %v", ok, err)
		}
		moved := filepath.Join(next, "EduWork-Electron.exe")
		if IsImported(path, exe) || !IsImported(path, moved) {
			t.Fatal("shortcut ownership did not follow relocation")
		}
		if err := os.Link(path, path+".copy"); err != nil {
			t.Fatal(err)
		}
		if IsImported(path, moved) {
			t.Fatal("shared shortcut accepted")
		}
	}
}

func checkShortcut(t *testing.T, path, root string) {
	t.Helper()
	link, err := newLink(path)
	if err != nil {
		t.Fatal(err)
	}
	defer link.close()
	target, err := link.loadTarget()
	exe := filepath.Join(root, "EduWork-Electron.exe")
	if err != nil || !strings.EqualFold(target, exe) {
		t.Fatalf("target=%q, want %q (err=%v)", target, exe, err)
	}
	object := link.object
	methods := (*shellLinkVTable)(unsafe.Pointer(object.RawVTable))
	for _, property := range []struct {
		name     string
		method   uintptr
		expected string
	}{
		{"working directory", methods.GetWorkingDirectory, root},
		{"description", methods.GetDescription, "EduWork"},
		{"icon", methods.GetIconLocation, exe},
	} {
		buffer := make([]uint16, 32768)
		var result uintptr
		if property.name == "icon" {
			index := int32(-1)
			result, _, _ = syscall.SyscallN(property.method, uintptr(unsafe.Pointer(object)), uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)), uintptr(unsafe.Pointer(&index)))
			if index != 0 {
				t.Fatalf("icon index=%d, want 0", index)
			}
		} else {
			result, _, _ = syscall.SyscallN(property.method, uintptr(unsafe.Pointer(object)), uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)))
		}
		if err := shortcutResult("read "+property.name, result); err != nil {
			t.Fatal(err)
		}
		actual := windows.UTF16ToString(buffer)
		if !strings.EqualFold(actual, property.expected) {
			t.Fatalf("%s: got %q want %q", property.name, actual, property.expected)
		}
	}
}
