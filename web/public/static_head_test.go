package public

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStaticThemeHEAD(t *testing.T) {
	r, _ := staticTestEngine(t)
	writeStaticTestFile(t, "data/theme/Lite/dist/assets/shared.js", "disk public asset")
	writeStaticTestFile(t, "data/private.txt", "must not leak")
	server := httptest.NewServer(r)
	defer server.Close()
	client := server.Client()

	for _, tt := range []struct {
		name, path string
		status     int
	}{
		{"Lite disk override", "/themes/Lite/dist/assets/shared.js", http.StatusOK},
		{"embedded admin", "/themes/__admin__/dist/assets/shared.js", http.StatusOK},
		{"metadata", "/themes/Lite/komari-theme.json", http.StatusOK},
		{"missing asset", "/themes/Lite/dist/assets/missing.js", http.StatusNotFound},
		{"disabled theme", "/themes/Other/dist/index.html", http.StatusNotFound},
		{"Lite traversal", "/themes/Lite/../../private.txt", http.StatusNotFound},
		{"encoded traversal", "/themes/Lite/%2e%2e/%2e%2e/private.txt", http.StatusNotFound},
		{"admin traversal", "/themes/__admin__/../../private.txt", http.StatusNotFound},
	} {
		t.Run(tt.name, func(t *testing.T) {
			get, err := client.Get(server.URL + tt.path)
			if err != nil {
				t.Fatal(err)
			}
			getBody, readErr := io.ReadAll(get.Body)
			get.Body.Close()
			if readErr != nil {
				t.Fatal(readErr)
			}
			head, err := client.Head(server.URL + tt.path)
			if err != nil {
				t.Fatal(err)
			}
			headBody, readErr := io.ReadAll(head.Body)
			head.Body.Close()
			if readErr != nil {
				t.Fatal(readErr)
			}
			if get.StatusCode != tt.status || head.StatusCode != tt.status {
				t.Fatalf("GET status=%d HEAD status=%d, want %d", get.StatusCode, head.StatusCode, tt.status)
			}
			if get.Header.Get("Content-Type") != head.Header.Get("Content-Type") {
				t.Errorf("GET type=%q HEAD type=%q", get.Header.Get("Content-Type"), head.Header.Get("Content-Type"))
			}
			if len(headBody) != 0 {
				t.Errorf("HEAD returned a %d-byte body", len(headBody))
			}
			if tt.status == http.StatusOK && head.ContentLength != int64(len(getBody)) {
				t.Errorf("HEAD length=%d, want GET body length=%d", head.ContentLength, len(getBody))
			}
		})
	}
}
