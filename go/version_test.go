package bench

import (
	"os"
	"strings"
	"testing"
)

// The release workflow tags go/v<Version>; the README must install that tag.
func TestVersionMatchesReadme(t *testing.T) {
	readme, err := os.ReadFile("README.md")
	if err != nil {
		t.Fatal(err)
	}
	install := "go get github.com/trybench/bench-sdk/go@v" + Version + "\n"
	if !strings.Contains(string(readme), install) {
		t.Fatalf("README.md does not contain %q", install)
	}
}
