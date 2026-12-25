//go:build !windows

package updater

import "errors"

func RunInspectInstall([]string) error {
	return errors.New("inspect-install is only supported on Windows")
}
