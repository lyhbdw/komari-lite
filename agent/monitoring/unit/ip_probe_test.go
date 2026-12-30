package monitoring

import (
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
)

type publicIPProbeTransport struct {
	mu       sync.Mutex
	payloads []string
	requests []*http.Request
	bodies   []*publicIPProbeBody
}

type publicIPProbeBody struct {
	reader strings.Reader
	mu     sync.Mutex
	closed bool
}

func (b *publicIPProbeBody) Read(p []byte) (int, error) { return b.reader.Read(p) }

func (b *publicIPProbeBody) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	return nil
}

func (t *publicIPProbeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	index := len(t.requests)
	t.requests = append(t.requests, r)
	if index >= len(t.payloads) {
		return nil, errors.New("unexpected provider request")
	}
	body := &publicIPProbeBody{reader: *strings.NewReader(t.payloads[index])}
	t.bodies = append(t.bodies, body)
	return &http.Response{
		StatusCode: 200,
		Body:       body,
		Request:    r,
	}, nil
}

func TestPublicIPProvidersFallbackAndCloseBodies(t *testing.T) {
	old4, old6 := ipv4HTTPClient, ipv6HTTPClient
	t.Cleanup(func() {
		ipv4HTTPClient, ipv6HTTPClient = old4, old6
	})

	v4Transport := &publicIPProbeTransport{payloads: []string{
		"provider response without an IPv4 address",
		"ip=198.51.100.10",
	}}
	ipv4HTTPClient = &http.Client{Transport: v4Transport}
	got4, err := GetIPv4Address()
	if err != nil || got4 != "198.51.100.10" {
		t.Fatalf("IPv4 probe=(%q, %v)", got4, err)
	}
	assertPublicIPProbeRequests(t, v4Transport, 2)

	firstSuccessTransport := &publicIPProbeTransport{payloads: []string{
		"ip=198.51.100.11",
		"this provider must not be queried",
	}}
	ipv4HTTPClient = &http.Client{Transport: firstSuccessTransport}
	gotFirst, err := GetIPv4Address()
	if err != nil || gotFirst != "198.51.100.11" {
		t.Fatalf("first IPv4 provider=(%q, %v)", gotFirst, err)
	}
	assertPublicIPProbeRequests(t, firstSuccessTransport, 1)
	if got := firstSuccessTransport.requests[0].URL.String(); got != "https://www.visa.cn/cdn-cgi/trace" {
		t.Fatalf("first IPv4 provider URL=%q", got)
	}

	v6Transport := &publicIPProbeTransport{payloads: []string{
		"provider response without an IPv6 address",
		"ip=2001:0db8:0000:0000:0000:0000:0000:0002",
	}}
	ipv6HTTPClient = &http.Client{Transport: v6Transport}
	got6, err := GetIPv6Address()
	if err != nil || got6 != "2001:0db8:0000:0000:0000:0000:0000:0002" {
		t.Fatalf("IPv6 probe=(%q, %v)", got6, err)
	}
	assertPublicIPProbeRequests(t, v6Transport, 2)
}

func assertPublicIPProbeRequests(t *testing.T, transport *publicIPProbeTransport, want int) {
	t.Helper()
	if len(transport.requests) != want {
		t.Fatalf("provider requests=%d; want %d", len(transport.requests), want)
	}
	if len(transport.bodies) != want {
		t.Fatalf("response bodies=%d; want %d", len(transport.bodies), want)
	}
	for index, request := range transport.requests {
		if request.Header.Get("User-Agent") != userAgent {
			t.Errorf("request %d User-Agent=%q; want %q", index, request.Header.Get("User-Agent"), userAgent)
		}
		transport.bodies[index].mu.Lock()
		closed := transport.bodies[index].closed
		transport.bodies[index].mu.Unlock()
		if !closed {
			t.Errorf("response body %d was not closed", index)
		}
	}
}

func TestPublicIPProvidersShareOneProbeLoop(t *testing.T) {
	source, err := os.ReadFile("ip.go")
	if err != nil {
		t.Fatal(err)
	}
	file, err := parser.ParseFile(token.NewFileSet(), "ip.go", source, 0)
	if err != nil {
		t.Fatal(err)
	}

	helperCount := 0
	ast.Inspect(file, func(node ast.Node) bool {
		if function, ok := node.(*ast.FuncDecl); ok && function.Name.Name == "probePublicIP" {
			helperCount++
		}
		return true
	})
	if helperCount != 1 {
		t.Fatalf("probePublicIP declarations=%d; want one shared provider loop", helperCount)
	}

	for _, name := range []string{"GetIPv4Address", "GetIPv6Address"} {
		var function *ast.FuncDecl
		ast.Inspect(file, func(node ast.Node) bool {
			candidate, ok := node.(*ast.FuncDecl)
			if ok && candidate.Name.Name == name {
				function = candidate
			}
			return true
		})
		if function == nil {
			t.Fatalf("missing %s", name)
		}
		calls := 0
		ast.Inspect(function.Body, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if ok {
				callee, ok := call.Fun.(*ast.Ident)
				if ok && callee.Name == "probePublicIP" {
					calls++
				}
			}
			return true
		})
		if calls != 1 {
			t.Errorf("%s probePublicIP calls=%d; want one", name, calls)
		}
	}
}

var _ io.ReadCloser = (*publicIPProbeBody)(nil)
