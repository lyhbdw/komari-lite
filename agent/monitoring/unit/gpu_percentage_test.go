package monitoring

import (
	"encoding/json"
	"encoding/xml"
	"errors"
	"math"
	"strconv"
	"testing"
)

func TestSMIPercentageParsing(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  float64
		err   error
	}{
		{"empty", "", 0, nil},
		{"whitespace", " \t\n", 0, nil},
		{"suffix only", "%", 0, nil},
		{"plain", "25", 25, nil},
		{"spaced suffix", " 25 % ", 25, nil},
		{"unicode whitespace", "\u200325 %\u00a0", 25, nil},
		{"fraction", "25.5%", 25.5, nil},
		{"zero", "0%", 0, nil},
		{"negative zero", "-0%", math.Copysign(0, -1), nil},
		{"negative", "-2.5%", -2.5, nil},
		{"above 100", "125%", 125, nil},
		{"plus sign", "+2.5%", 2.5, nil},
		{"exponent", "1e2 %", 100, nil},
		{"nan", "NaN", math.NaN(), nil},
		{"positive infinity", "+Inf", math.Inf(1), nil},
		{"negative infinity", "-Inf", math.Inf(-1), nil},
		{"double suffix", "25%%", 0, strconv.ErrSyntax},
		{"wrong unit", "25 C", 0, strconv.ErrSyntax},
		{"invalid", "N/A", 0, strconv.ErrSyntax},
		{"overflow", "1e309", 0, strconv.ErrRange},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parsePercentageValue(tc.input)
			if !errors.Is(err, tc.err) {
				t.Fatalf("parse error = %v, want %v", err, tc.err)
			}
			checkSMIPercentage(t, got, tc.want)

			payload, err := json.Marshal(map[string]any{"card0": map[string]any{
				"Card series": "Fixture GPU", "GPU use (%)": tc.input,
				"VRAM Total Memory (B)": "2048", "VRAM Total Used Memory (B)": "512",
				"Temperature (Sensor junction) (C)": "65",
			}})
			if err != nil {
				t.Fatal(err)
			}
			amd, err := (&ROCmSMI{data: payload}).GatherDetailedInfo()
			if err != nil || len(amd) != 1 {
				t.Fatalf("AMD gather = %v, %v", amd, err)
			}
			checkSMIPercentage(t, amd[0].Utilization, tc.want)
			if amd[0].Name != "Fixture GPU" || amd[0].MemoryTotal != 2048 || amd[0].MemoryUsed != 512 || amd[0].Temperature != 65 {
				t.Fatalf("AMD non-utilization fields changed: %+v", amd[0])
			}

			gpu := nvidiaSMIGPU{ProductName: "Fixture GPU"}
			gpu.Utilization.GPUUtil = tc.input
			gpu.FrameBufferMemoryUsage.Total = "2 MiB"
			gpu.FrameBufferMemoryUsage.Used = "1 MiB"
			gpu.Temperature.GPUTemp = "65 C"
			payload, err = xml.Marshal(nvidiaSMIXMLResult{GPUs: []nvidiaSMIGPU{gpu}})
			if err != nil {
				t.Fatal(err)
			}
			nvidia := &NvidiaSMI{data: payload}
			usage, err := nvidia.GatherUsage()
			if err != nil || len(usage) != 1 {
				t.Fatalf("NVIDIA usage = %v, %v", usage, err)
			}
			checkSMIPercentage(t, usage[0], tc.want)
			details, err := nvidia.GatherDetailedInfo()
			if err != nil || len(details) != 1 {
				t.Fatalf("NVIDIA gather = %v, %v", details, err)
			}
			checkSMIPercentage(t, details[0].Utilization, tc.want)
			if details[0].Name != "Fixture GPU" || details[0].MemoryTotal != 2<<20 || details[0].MemoryUsed != 1<<20 || details[0].Temperature != 65 {
				t.Fatalf("NVIDIA non-utilization fields changed: %+v", details[0])
			}
		})
	}
}

func TestROCmUtilizationMissingOrNonString(t *testing.T) {
	for _, payload := range []string{
		`{"card0":{}}`,
		`{"card0":{"GPU use (%)":25}}`,
		`{"card0":{"GPU use (%)":null}}`,
		`{"card0":{"GPU use (%)":true}}`,
	} {
		infos, err := (&ROCmSMI{data: []byte(payload)}).GatherDetailedInfo()
		if err != nil || len(infos) != 1 || infos[0] != (AMDGPUInfo{}) {
			t.Fatalf("gather %s = %+v, %v; want one zero-value GPU", payload, infos, err)
		}
	}
}

func checkSMIPercentage(t *testing.T, got, want float64) {
	t.Helper()
	if math.IsNaN(want) && math.IsNaN(got) {
		return
	}
	if math.Float64bits(got) != math.Float64bits(want) {
		t.Fatalf("utilization = %v, want %v", got, want)
	}
}
