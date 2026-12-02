package public

import (
	"archive/tar"
	"bytes"
	"fmt"
	"io"
	"path"
	"strings"

	"github.com/klauspost/compress/zstd"
)

var defaultDistFiles map[string][]byte
var adminDistFiles map[string][]byte

func loadEmbeddedDist() (map[string][]byte, error) {
	return decodeEmbeddedDist(embeddedDistArchive)
}

func decodeEmbeddedDist(archive []byte) (map[string][]byte, error) {
	decoder, err := zstd.NewReader(nil)
	if err != nil {
		return nil, fmt.Errorf("open zstd archive: %w", err)
	}
	defer decoder.Close()

	tarBytes, err := decoder.DecodeAll(archive, nil)
	if err != nil {
		return nil, fmt.Errorf("decode zstd archive: %w", err)
	}

	files := make(map[string][]byte)
	tarData := bytes.NewReader(tarBytes)
	reader := tar.NewReader(tarData)
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read tar entry: %w", err)
		}

		name := path.Clean(strings.ReplaceAll(header.Name, "\\", "/"))
		if header.Typeflag == tar.TypeDir && name == "." {
			continue
		}
		if name == "." || name == ".." ||
			strings.HasPrefix(name, "../") ||
			strings.HasPrefix(name, "/") ||
			strings.ContainsRune(name, '\x00') {
			return nil, fmt.Errorf("invalid embedded tar path %q", name)
		}

		switch header.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg, tar.TypeRegA:
			if header.Size < 0 || uint64(header.Size) > uint64(^uint(0)>>1) {
				return nil, fmt.Errorf("invalid embedded tar entry size %q: %d", name, header.Size)
			}
			remaining := tarData.Len()
			if header.Size > int64(remaining) {
				return nil, fmt.Errorf("embedded tar entry %q exceeds archive remainder: %d > %d", name, header.Size, remaining)
			}
			content := make([]byte, int(header.Size))
			if _, err := io.ReadFull(reader, content); err != nil {
				return nil, fmt.Errorf("read tar entry %q: %w", name, err)
			}
			if _, exists := files[name]; exists {
				return nil, fmt.Errorf("duplicate tar entry %q", name)
			}
			files[name] = content
		default:
			return nil, fmt.Errorf("unsupported tar entry %q type %d", name, header.Typeflag)
		}
	}

	if _, ok := files[IndexFile]; !ok {
		return nil, fmt.Errorf("tar archive does not contain %q", IndexFile)
	}
	return files, nil
}
