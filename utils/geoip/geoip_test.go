package geoip_test

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/utils/geoip"
)

// Live provider checks require the public network and are not unit tests.
func requireLiveGeoIP(t *testing.T) {
	t.Helper()
	if os.Getenv("KOMARI_GEOIP_LIVE_TESTS") != "1" {
		t.Skip("live GeoIP integration test; set KOMARI_GEOIP_LIVE_TESTS=1 to opt in")
	}
	isolateGeoIPTest(t)
}

func isolateGeoIPTest(t *testing.T) {
	t.Helper()
	t.Chdir(t.TempDir())
	db := dbcore.OpenTestDB(t)
	dbcore.SwapInstance(t, db)
	if err := db.AutoMigrate(&models.Log{}); err != nil {
		t.Fatal(err)
	}
	previous := geoip.CurrentProvider
	t.Cleanup(func() { geoip.CurrentProvider = previous })
}

func TestMmdbRejectsFailedDownload(t *testing.T) {
	isolateGeoIPTest(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer server.Close()
	oldURL, oldPath := geoip.GeoIpUrl, geoip.GeoIpFilePath
	geoip.GeoIpUrl = server.URL
	geoip.GeoIpFilePath = filepath.Join(t.TempDir(), "GeoLite2-Country.mmdb")
	t.Cleanup(func() { geoip.GeoIpUrl, geoip.GeoIpFilePath = oldURL, oldPath })

	provider, err := geoip.NewMaxMindGeoIPService()
	if provider != nil {
		provider.Close()
		t.Fatal("failed download returned a provider")
	}
	if err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("download error=%v, want HTTP 503", err)
	}
	if _, err := os.Stat(geoip.GeoIpFilePath); !os.IsNotExist(err) {
		t.Fatalf("failed download published a database: %v", err)
	}
}

// 测试GeoIP数据库的初始化和更新功能
func TestMmdb(t *testing.T) {
	requireLiveGeoIP(t)
	orig := geoip.GeoIpFilePath
	geoip.GeoIpFilePath = filepath.Join(t.TempDir(), "GeoLite2-Country.mmdb")
	defer func() { geoip.GeoIpFilePath = orig }()
	provider, err := geoip.NewMaxMindGeoIPService()
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	geoip.CurrentProvider = provider
	testIpAddr(t)
}
func TestIpApi(t *testing.T) {
	requireLiveGeoIP(t)
	provider, err := geoip.NewIPAPIService()
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	geoip.CurrentProvider = provider
	testIpAddr(t)
}

func TestGeojs(t *testing.T) {
	requireLiveGeoIP(t)
	provider, err := geoip.NewGeoJSService()
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	geoip.CurrentProvider = provider
	testIpAddr(t)
}

func TestIpInfo(t *testing.T) {
	requireLiveGeoIP(t)
	provider, err := geoip.NewIPInfoService()
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	geoip.CurrentProvider = provider
	testIpAddr(t)
}
func testIpAddr(t *testing.T) {
	// IPv4
	ipaddr := "8.8.8.8"
	ip := net.ParseIP(ipaddr)
	record, err := geoip.GetGeoInfo(ip)
	if err != nil {
		t.Logf("Failed to get GeoIP info for IP %s: %v", ipaddr, err)
	}

	if record != nil {
		if record.ISOCode == "" && record.Name == "" {
			t.Errorf("Country information is missing for IP %s", ipaddr)
		}
		t.Logf("IPv4:[%s]%s - %s", ipaddr, record.ISOCode, record.Name)
	} else {
		t.Logf("GeoIP record is nil for IP %s (possibly rate limited: %v)", ipaddr, err)
	}

	// IPv6
	ipaddr = "2001:4860:4860::8888"
	ip = net.ParseIP(ipaddr)
	record, err = geoip.GetGeoInfo(ip)
	if err != nil {
		t.Logf("GetGeoInfo IPv6 %s returned error: %v", ipaddr, err)
	}
	if record != nil {
		if record.ISOCode == "" && record.Name == "" {
			t.Errorf("Country information is missing for IPv6 %s", ipaddr)
		}
		t.Logf("IPv6:[%s]%s - %s", ipaddr, record.ISOCode, record.Name)
	} else {
		t.Logf("GeoIP record is nil for IPv6 %s", ipaddr)
	}
}

func TestUnicodeEmoji(t *testing.T) {
	ISOCode := "CN"
	emoji := geoip.GetRegionUnicodeEmoji(ISOCode)
	if emoji != "🇨🇳" {
		t.Errorf("Expected emoji for %s, got %s", ISOCode, emoji)
	}
	t.Logf("Emoji for %s: %s", ISOCode, emoji)
}
