package agent

import (
	"testing"
	"time"
)

func TestJitteredInterval(t *testing.T) {
	if JitteredInterval(time.Minute, func() float64 { return 0 }) != 48*time.Second || JitteredInterval(time.Minute, func() float64 { return 0.5 }) != time.Minute || JitteredInterval(time.Minute, func() float64 { return 0.999999 }) > 72*time.Second {
		t.Error("bounds")
	}
	seen := map[time.Duration]bool{}
	for i := 0; i < 1000; i++ {
		d := JitteredInterval(time.Minute, nil)
		if d < 48*time.Second || d > 72*time.Second {
			t.Fatal(d)
		}
		seen[d] = true
	}
	if len(seen) <= 10 {
		t.Error("doesn't spread agents out")
	}
}

func TestRetryAfter(t *testing.T) {
	none := func() float64 { return 0 }
	epoch := time.UnixMilli(0)
	if RetryAfter("10", epoch, none) != 10*time.Second || RetryAfter(" 7 ", epoch, none) != 7*time.Second {
		t.Error("seconds")
	}
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	if d := RetryAfter("Sat, 05 Dec 2026 10:00:20 GMT", now, none); d != 20*time.Second {
		t.Error("date", d)
	}
	if RetryAfter("0", epoch, none) != time.Second || RetryAfter("86400", epoch, none) != MaxRetryAfter || RetryAfter("", epoch, none) != DefaultRetryAfter || RetryAfter("soon", epoch, none) != DefaultRetryAfter || RetryAfter("Sat, 05 Dec 2026 09:00:00 GMT", now, none) != time.Second {
		t.Error("clamps")
	}
	for i := 0; i < 200; i++ {
		if d := RetryAfter("10", time.Now(), nil); d < 10*time.Second || d > 12*time.Second {
			t.Fatal(d)
		}
	}
}
