package version

import "testing"

func TestBuild(t *testing.T) {
	cases := []struct{ injected, pkg, want string }{
		{"v0.3.30", "0.1.0", "0.3.30"},
		{"0.3.30-rc.1", "0.1.0", "0.3.30-rc.1"},
		{"", "0.1.0", "0.1.0-dev"},
		{"main", "0.1.0", "0.1.0-dev"},
		{"", "nope", "0.0.0-dev"},
		{" v1.2.3+abc ", "0.1.0", "1.2.3+abc"},
	}
	for _, c := range cases {
		if got := Build(c.injected, c.pkg); got != c.want {
			t.Errorf("Build(%q, %q) = %q, want %q", c.injected, c.pkg, got, c.want)
		}
	}
	if Agent() != "0.1.0-dev" {
		t.Errorf("Agent() = %q", Agent())
	}
}
