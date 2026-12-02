package public

import (
	"archive/tar"
	"bytes"
	"runtime"
	"testing"

	"github.com/klauspost/compress/zstd"
)

type embeddedDistTestEntry struct {
	name     string
	typeFlag byte
	content  []byte
}

func encodeEmbeddedDistTestArchive(t *testing.T, entries ...embeddedDistTestEntry) []byte {
	t.Helper()
	var tarData bytes.Buffer
	writer := tar.NewWriter(&tarData)
	for _, entry := range entries {
		typeFlag := entry.typeFlag
		if typeFlag == 0 {
			typeFlag = tar.TypeReg
		}
		header := &tar.Header{Name: entry.name, Mode: 0600, Size: int64(len(entry.content)), Typeflag: typeFlag}
		if err := writer.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if typeFlag == tar.TypeReg || typeFlag == tar.TypeRegA {
			if _, err := writer.Write(entry.content); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer encoder.Close()
	return encoder.EncodeAll(tarData.Bytes(), nil)
}

func TestDecodeEmbeddedDistRejectsOversizedTruncatedEntry(t *testing.T) {
	var tarData bytes.Buffer
	writer := tar.NewWriter(&tarData)
	if err := writer.WriteHeader(&tar.Header{Name: IndexFile, Mode: 0600, Size: 1 << 62, Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := tarData.Write(make([]byte, 1024)); err != nil {
		t.Fatal(err)
	}
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	archive := encoder.EncodeAll(tarData.Bytes(), nil)
	encoder.Close()

	defer func() {
		if recovered := recover(); recovered != nil {
			t.Fatalf("decodeEmbeddedDist panicked on truncated oversized entry: %v", recovered)
		}
	}()
	if _, err := decodeEmbeddedDist(archive); err == nil {
		t.Fatal("decodeEmbeddedDist accepted truncated oversized entry")
	}
}

func TestDecodeEmbeddedDist(t *testing.T) {
	archive := encodeEmbeddedDistTestArchive(t,
		embeddedDistTestEntry{name: "index.html", content: []byte("<html>ok</html>")},
		embeddedDistTestEntry{name: "assets/app-a1b2.js", content: []byte("asset")},
	)
	files, err := decodeEmbeddedDist(archive)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(files[IndexFile]); got != "<html>ok</html>" {
		t.Fatalf("index.html=%q", got)
	}
	if got := string(files["assets/app-a1b2.js"]); got != "asset" {
		t.Fatalf("asset=%q", got)
	}
}

func TestDecodeEmbeddedDistSyntheticLargeEntryAllocationBudget(t *testing.T) {
	payload := bytes.Repeat([]byte("x"), 16<<20)
	archive := encodeEmbeddedDistTestArchive(t,
		embeddedDistTestEntry{name: "index.html", content: []byte("ok")},
		embeddedDistTestEntry{name: "assets/large.bin", content: payload},
	)
	payloadSize := len(payload)
	payload = nil
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	files, err := decodeEmbeddedDist(archive)
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(files["assets/large.bin"]); got != payloadSize {
		t.Fatalf("large entry size=%d, want %d", got, payloadSize)
	}
	allocated := after.TotalAlloc - before.TotalAlloc
	t.Logf("synthetic TotalAlloc delta=%d bytes for %d-byte asset (not peak RSS)", allocated, payloadSize)
	if allocated >= uint64(payloadSize)*9/4 {
		t.Fatalf("decode allocated %d bytes for %d-byte asset; want less than 2.25x", allocated, payloadSize)
	}
}

func TestDecodeEmbeddedDistRejectsUnsafeOrInvalidEntries(t *testing.T) {
	for _, tt := range []struct {
		name    string
		entries []embeddedDistTestEntry
	}{
		{"missing index", []embeddedDistTestEntry{{name: "asset.js", content: []byte("asset")}}},
		{"path traversal", []embeddedDistTestEntry{{name: "../index.html", content: []byte("bad")}}},
		{"duplicate file", []embeddedDistTestEntry{{name: "index.html", content: []byte("one")}, {name: "index.html", content: []byte("two")}}},
		{"unsupported entry", []embeddedDistTestEntry{{name: "index.html", content: []byte("ok")}, {name: "link", typeFlag: tar.TypeSymlink}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			archive := encodeEmbeddedDistTestArchive(t, tt.entries...)
			if _, err := decodeEmbeddedDist(archive); err == nil {
				t.Fatal("decodeEmbeddedDist succeeded for invalid archive")
			}
		})
	}
}

// Corruption must be detected even when tar.Next has already seen its end marker.
func TestDecodeEmbeddedDistRejectsCorruptZstdTail(t *testing.T) {
	fixtures := map[string][]byte{
		"small checksummed tar": encodeEmbeddedDistTestArchive(t, embeddedDistTestEntry{name: IndexFile, content: []byte("ok")}),
		"real visitor dist":     embeddedDistArchive,
		"real admin dist":       embeddedAdminDistArchive,
	}
	for name, good := range fixtures {
		t.Run(name, func(t *testing.T) {
			corrupt := append([]byte(nil), good...)
			corrupt[len(corrupt)-1] ^= 1
			for symptom, archive := range map[string][]byte{
				"bad checksum":              corrupt,
				"truncated checksum":        good[:len(good)-1],
				"trailing garbage":          append(append([]byte(nil), good...), []byte("junk")...),
				"truncated following frame": append(append([]byte(nil), good...), 0x28, 0xb5, 0x2f, 0xfd),
			} {
				t.Run(symptom, func(t *testing.T) {
					oracle, err := zstd.NewReader(nil)
					if err != nil {
						t.Fatal(err)
					}
					defer oracle.Close()
					if _, err := oracle.DecodeAll(archive, nil); err == nil {
						t.Fatal("corrupt fixture is not rejected by complete zstd decoding")
					}
					if files, err := decodeEmbeddedDist(archive); err == nil || files != nil {
						t.Fatalf("corrupt zstd accepted: error=%v, returned files=%d", err, len(files))
					}
				})
			}
		})
	}
}

// This exercises the actual shipped archives, proving decoded content remains
// byte-for-byte identical. Allocation counters are diagnostic only: they do
// not measure peak RSS and are not a reliable acceptance metric for startup.
func TestDecodeEmbeddedDistRealArchivesContentPreserved(t *testing.T) {
	for _, fixture := range []struct {
		name     string
		archive  []byte
		expected map[string][]byte
	}{
		{"visitor", embeddedDistArchive, defaultDistFiles},
		{"admin", embeddedAdminDistArchive, adminDistFiles},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			payloadBytes := 0
			for _, content := range fixture.expected {
				payloadBytes += len(content)
			}
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			files, err := decodeEmbeddedDist(fixture.archive)
			runtime.ReadMemStats(&after)
			if err != nil {
				t.Fatal(err)
			}
			if len(files) != len(fixture.expected) {
				t.Fatalf("file count=%d want=%d", len(files), len(fixture.expected))
			}
			for name, expected := range fixture.expected {
				if !bytes.Equal(files[name], expected) {
					t.Fatalf("decoded file changed: %s", name)
				}
			}
			allocated := after.TotalAlloc - before.TotalAlloc
			t.Logf("real %s: TotalAlloc delta=%d B, payload=%d B; diagnostic only", fixture.name, allocated, payloadBytes)
			runtime.KeepAlive(files)
		})
	}
}

// Startup constructs a new decoder for each embedded archive. Include decoder
// construction and teardown in B/op; this is not a warm decoder benchmark.
func BenchmarkDecodeEmbeddedDistRealArchives(b *testing.B) {
	for _, fixture := range []struct {
		name    string
		archive []byte
	}{
		{"visitor", embeddedDistArchive}, {"admin", embeddedAdminDistArchive},
	} {
		b.Run(fixture.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(fixture.archive)))
			for b.Loop() {
				files, err := decodeEmbeddedDist(fixture.archive)
				if err != nil {
					b.Fatal(err)
				}
				runtime.KeepAlive(files)
			}
		})
	}
}
