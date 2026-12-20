package agent

import (
	"math"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
)

// When the agent reports next (schedule.ts). Agents started together would otherwise report in lockstep forever:
// each wait is the interval ±20%, so they spread out. When the hub is busy it answers 429 with Retry-After, and
// the agent waits that long (plus jitter) before trying again.

// Jitter is ±this fraction of the interval.
const Jitter = 0.2

// MaxRetryAfter caps Retry-After (a bad header can't park the agent for hours).
const MaxRetryAfter = 10 * time.Minute

// DefaultRetryAfter is a 429's wait without a usable Retry-After.
const DefaultRetryAfter = 30 * time.Second

func jsRound(x float64) float64 { return math.Floor(x + 0.5) }

// JitteredInterval is the interval with ±20% jitter. random returns [0, 1).
func JitteredInterval(interval time.Duration, random func() float64) time.Duration {
	if random == nil {
		random = rand.Float64
	}
	ms := float64(interval.Milliseconds())
	return time.Duration(jsRound(ms*(1-Jitter+2*Jitter*random()))) * time.Millisecond
}

var reDigits = regexp.MustCompile(`^\d+$`)

// RetryAfter is how long a 429 says to wait: Retry-After as seconds or an HTTP date, at least 1 s and at most
// MaxRetryAfter, plus up to 20% jitter so turned-away agents don't all come back at once.
func RetryAfter(header string, now time.Time, random func() float64) time.Duration {
	if random == nil {
		random = rand.Float64
	}
	ms := float64(DefaultRetryAfter.Milliseconds())
	if v := strings.Trim(header, core.JSWhitespace); v != "" {
		if reDigits.MatchString(v) {
			n, _ := strconv.ParseFloat(v, 64)
			ms = n * 1000
		} else if at, err := http.ParseTime(v); err == nil {
			ms = float64(at.UnixMilli() - now.UnixMilli())
		} else if at, ok := core.ParseJSDate(v); ok {
			ms = float64(at.UnixMilli() - now.UnixMilli())
		}
	}
	base := math.Min(float64(MaxRetryAfter.Milliseconds()), math.Max(1000, ms))
	return time.Duration(jsRound(base*(1+Jitter*random()))) * time.Millisecond
}
