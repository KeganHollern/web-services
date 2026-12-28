package game

import (
	"net/netip"
	"time"
)

const limitWindow = time.Minute

// limiter counts what each address did in the last minute. The lock of the hub
// guards it.
type limiter struct {
	max  int
	seen map[string][]time.Time
}

func newLimiter(max int) *limiter {
	return &limiter{max: max, seen: make(map[string][]time.Time)}
}

// allow says whether the address may do it once more. A refused try doesn't
// count, so waiting for a minute always helps.
func (l *limiter) allow(address string, now time.Time) bool {
	recent := l.recent(address, now)
	if len(recent) >= l.max {
		return false
	}
	l.seen[address] = append(recent, now)
	return true
}

func (l *limiter) sweep(now time.Time) {
	for address := range l.seen {
		if recent := l.recent(address, now); len(recent) == 0 {
			delete(l.seen, address)
		}
	}
}

func (l *limiter) recent(address string, now time.Time) []time.Time {
	times := l.seen[address]
	for len(times) > 0 && now.Sub(times[0]) >= limitWindow {
		times = times[1:]
	}
	return times
}

// limitKey returns what counts as one address. A home with IPv6 has a whole /64
// of them and could use a new one for every try.
func limitKey(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	addr = addr.Unmap()
	if addr.Is4() {
		return addr.String()
	}
	prefix, err := addr.WithZone("").Prefix(64)
	if err != nil {
		return ip
	}
	return prefix.String()
}
