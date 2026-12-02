package public

import (
	"encoding/json"
	"path"
	"strings"

	"github.com/gin-gonic/gin"
)

const immutableAssetCacheControl = "public, max-age=31536000, immutable"

// Only the build-owned embedded Vite manifest establishes generated outputs.
// Never infer fingerprints from filenames or trust a disk override's manifest.
// A missing, malformed or inconsistent manifest disables immutable caching.
func generatedAssetPaths(files map[string][]byte) map[string]bool {
	var manifest map[string]struct {
		File   string   `json:"file"`
		CSS    []string `json:"css"`
		Assets []string `json:"assets"`
	}
	if err := json.Unmarshal(files[".vite/manifest.json"], &manifest); err != nil || len(manifest) == 0 {
		return nil
	}
	generated := make(map[string]bool)
	for _, entry := range manifest {
		if entry.File == "" {
			return nil
		}
		outputs := append([]string{entry.File}, entry.CSS...)
		outputs = append(outputs, entry.Assets...)
		for _, name := range outputs {
			if name == "." || path.Clean(name) != name || strings.HasPrefix(name, "/") || strings.HasPrefix(name, "../") || strings.ContainsAny(name, "\\\x00?#") {
				return nil
			}
			if _, exists := files[name]; !exists {
				return nil
			}
			// Documents and fixed root icons are mutable even if listed by mistake.
			ext := strings.ToLower(path.Ext(name))
			base := strings.ToLower(path.Base(name))
			if !strings.HasPrefix(name, "assets/") || ext == ".html" || ext == ".htm" || ext == ".ico" || base == "favicon.svg" || base == "apple-touch-icon.png" {
				continue
			}
			generated[name] = true
		}
	}
	return generated
}

func setStaticAssetCacheHeader(c *gin.Context, generated bool) {
	if generated {
		c.Header("Cache-Control", immutableAssetCacheControl)
	}
}
