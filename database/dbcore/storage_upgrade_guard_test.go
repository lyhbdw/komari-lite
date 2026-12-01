package dbcore

import (
	"archive/zip"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/lyhbdw/komari-lite/cmd/flags"
	appconfig "github.com/lyhbdw/komari-lite/internal/config"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func storageUpgradeFixture(t *testing.T, previous, current string) string {
	t.Helper()
	oldInstance, oldVersion, oldExisted := instance, versionID, dbFileExistedAtStartup
	oldFile, oldType, oldSetDB := flags.DatabaseFile, flags.DatabaseType, appconfig.SetDb
	t.Cleanup(func() {
		_ = Close()
		instance, versionID, dbFileExistedAtStartup = oldInstance, oldVersion, oldExisted
		flags.DatabaseFile, flags.DatabaseType, appconfig.SetDb = oldFile, oldType, oldSetDB
	})
	dir := t.TempDir()
	flags.DatabaseFile, flags.DatabaseType = filepath.Join(dir, "synthetic.db"), flags.DatabaseTypeSQLite
	instance, versionID, dbFileExistedAtStartup = nil, current, false
	db, err := gorm.Open(sqlite.Open(flags.DatabaseFile), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	if err := db.AutoMigrate(&appconfig.ConfigItem{}); err != nil {
		t.Fatal(err)
	}
	items := []appconfig.ConfigItem{{Key: "synthetic_config", Value: `"before-migration"`}}
	if previous != "" {
		items = append(items, appconfig.ConfigItem{Key: SystemVersionKey, Value: strconv.Quote(previous)})
	}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}
	return dir
}

func storageUpgradeBackups(t *testing.T, dir string, want int) []string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(dir, "backup", "upgrade-*.zip"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) != want {
		t.Fatalf("upgrade backups=%d want=%d", len(paths), want)
	}
	return paths
}

func TestStorageUpgradeMarkerGuards(t *testing.T) {
	for _, tc := range []struct {
		name, previous, current, want string
		backups                       int
	}{
		{"empty-version", "old", "", "old", 0},
		{"same-version", "same", "same", "same", 0},
		{"existing-unversioned", "", "new", "new", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := storageUpgradeFixture(t, tc.previous, tc.current)
			if err := doInitialize(); err != nil {
				t.Fatal(err)
			}
			got, err := readSystemVersion()
			if err != nil || got != tc.want {
				t.Fatalf("marker=%q err=%v want=%q", got, err, tc.want)
			}
			storageUpgradeBackups(t, dir, tc.backups)
		})
	}
}

func TestStorageUpgradeSnapshotPrecedesConfigMigration(t *testing.T) {
	dir := storageUpgradeFixture(t, "old", "new")
	original := appconfig.SetDb
	appconfig.SetDb = func(db *gorm.DB) error {
		if err := original(db); err != nil {
			return err
		}
		return db.Model(&appconfig.ConfigItem{}).Where("key = ?", "synthetic_config").Update("value", `"after-migration"`).Error
	}
	if err := doInitialize(); err != nil {
		t.Fatal(err)
	}
	paths := storageUpgradeBackups(t, dir, 1)
	archive, err := zip.OpenReader(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	var snapshot string
	for _, file := range archive.File {
		if file.Name != "komari.db" {
			continue
		}
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(r)
		r.Close()
		if err != nil {
			t.Fatal(err)
		}
		snapshot = filepath.Join(t.TempDir(), "snapshot.db")
		if err := os.WriteFile(snapshot, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if snapshot == "" {
		t.Fatal("main database missing from upgrade archive")
	}
	db, err := gorm.Open(sqlite.Open("file:"+snapshot+"?mode=ro"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	var item appconfig.ConfigItem
	if err := db.First(&item, "key = ?", "synthetic_config").Error; err != nil {
		t.Fatal(err)
	}
	if item.Value != `"before-migration"` {
		t.Fatalf("snapshot contains migrated config: %q", item.Value)
	}
	if err := db.First(&appconfig.ConfigItem{}, "key = ? AND value = ?", SystemVersionKey, strconv.Quote("old")).Error; err != nil {
		t.Fatal("snapshot lost old version:", err)
	}
	if got, err := readSystemVersion(); err != nil || got != "new" {
		t.Fatalf("marker=%q err=%v", got, err)
	}
	if err := Close(); err != nil {
		t.Fatal(err)
	}
	if err := doInitialize(); err != nil {
		t.Fatal(err)
	}
	storageUpgradeBackups(t, dir, 1)
}

func TestStorageUpgradeBackupFailureDoesNotAdvanceMarker(t *testing.T) {
	dir := storageUpgradeFixture(t, "old", "new")
	obstruction := filepath.Join(dir, "backup")
	if err := os.WriteFile(obstruction, []byte("synthetic backup obstruction"), 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := doInitialize(); err != nil {
			t.Fatal(err)
		}
		if got, err := readSystemVersion(); err != nil || got != "old" {
			t.Fatalf("failed backup advanced marker=%q err=%v", got, err)
		}
		if err := Close(); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(obstruction); err != nil {
		t.Fatal(err)
	}
	if err := doInitialize(); err != nil {
		t.Fatal(err)
	}
	if got, err := readSystemVersion(); err != nil || got != "new" {
		t.Fatalf("retry marker=%q err=%v", got, err)
	}
	storageUpgradeBackups(t, dir, 1)
}
