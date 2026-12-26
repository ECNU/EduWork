package updater

// InspectExitError carries a structured process exit code returned by
// `EduWork-Updater.exe inspect-install` so NSIS can map UTF-16LE verification
// outcomes without parsing CP_ACP console text.
type InspectExitError struct {
	Code int
	Err  error
}

func (e *InspectExitError) Error() string {
	if e == nil || e.Err == nil {
		return ""
	}
	return e.Err.Error()
}

func (e *InspectExitError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

const (
	InspectExitPathInvalid          = 10
	InspectExitPathOwnership        = 11
	InspectExitPathWritable         = 12
	InspectExitAppRunning           = 13
	InspectExitRelocationConflict   = 14
	InspectExitOldInstallStillAlive = 20
	InspectExitOldInstallPartial    = 21
)
