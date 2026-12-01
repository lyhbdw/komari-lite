package dbcore

import (
	"path/filepath"
	"testing"

	"github.com/lyhbdw/komari-lite/cmd/flags"
)

// Only doInitialize runs, against a brand-new t.TempDir file; no server starts.
func TestStorageAuditFreshInstallVersionMarker(t *testing.T) {
	oldInstance, oldVersion, oldExisted := instance, versionID, dbFileExistedAtStartup
	oldFile, oldType := flags.DatabaseFile, flags.DatabaseType
	defer func() {
		_ = Close()
		instance = oldInstance
		versionID = oldVersion
		dbFileExistedAtStartup = oldExisted
		flags.DatabaseFile = oldFile
		flags.DatabaseType = oldType
	}()
	dir := t.TempDir()
	flags.DatabaseFile = filepath.Join(dir, "synthetic.db")
	flags.DatabaseType = flags.DatabaseTypeSQLite
	versionID = "synthetic-audit-version"
	dbFileExistedAtStartup = false
	if err := doInitialize(); err != nil {
		t.Fatal(err)
	}
	first, err := readSystemVersion()
	if err != nil {
		t.Fatal(err)
	}
	if err = Close(); err != nil {
		t.Fatal(err)
	}
	if err = doInitialize(); err != nil {
		t.Fatal(err)
	}
	second, err := readSystemVersion()
	if err != nil {
		t.Fatal(err)
	}
	backups, err := filepath.Glob(filepath.Join(dir, "backup", "upgrade-*.zip"))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("first_marker=%q second_marker=%q same_version_restart_backups=%d", first, second, len(backups))
	if first != versionID {
		t.Errorf("fresh install did not persist marker: got %q want %q", first, versionID)
	}
	if len(backups) != 0 {
		t.Errorf("same-version second startup created %d unnecessary upgrade backups", len(backups))
	}
}
