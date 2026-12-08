package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestSentinelHydratorBoundedCacheEviction(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"contents": []map[string]string{
				{"uri": body["uri"], "text": "ok:" + body["uri"]},
			},
		})
	}))
	defer srv.Close()

	h := NewSentinelHydrator(srv.URL, "tok", time.Minute)
	h.maxEntries = 16
	mf := &CatalogManifest{Bundle: "b", GatewayURL: srv.URL}

	for i := 0; i < 64; i++ {
		uri := "records://item/" + string(rune('a'+i%26)) + "/" + time.Duration(i).String()
		if _, err := h.FetchForStat(mf, "s", uri); err != nil {
			t.Fatalf("FetchForStat(%d) failed: %v", i, err)
		}
	}

	h.mu.Lock()
	got := len(h.cache)
	h.mu.Unlock()
	if got > 16 {
		t.Fatalf("cache grew unbounded: got %d entries, want <= 16", got)
	}
}

func TestSentinelHydratorStatToOpenPinPreventsTTLRace(t *testing.T) {
	var tick atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := tick.Add(1)
		payload := "short"
		if n > 1 {
			payload = "much-longer-payload-causing-nfs-truncation"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"contents": []map[string]string{
				{"uri": "records://status", "text": payload},
			},
		})
	}))
	defer srv.Close()

	now := time.Unix(1_700_000_000, 0)
	h := NewSentinelHydrator(srv.URL, "tok", 1*time.Second)
	h.nowFunc = func() time.Time { return now }
	h.statGrace = 500 * time.Millisecond
	mf := &CatalogManifest{Bundle: "b", GatewayURL: srv.URL}

	// T=0.000s: initial population
	b1, err := h.FetchForStat(mf, "s", "records://status")
	if err != nil {
		t.Fatalf("initial Stat failed: %v", err)
	}

	// T=0.990s: Reader B calls Stat just 10ms before TTL expires -> hits cache and pins entry
	now = now.Add(990 * time.Millisecond)
	bStat, err := h.FetchForStat(mf, "s", "records://status")
	if err != nil {
		t.Fatalf("second Stat failed: %v", err)
	}

	// T=1.020s: TTL has now expired (1.020s > 1.000s), but Open arrives 30ms after Stat (< 500ms grace)!
	now = now.Add(30 * time.Millisecond)
	bOpen, err := h.FetchForOpen(mf, "s", "records://status")
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	if string(bOpen) != string(bStat) || string(bOpen) != string(b1) {
		t.Fatalf("Stat/Open mismatch across TTL boundary: stat=%q open=%q", bStat, bOpen)
	}

	// T=2.000s: After both TTL and statGrace expire, next Stat refreshes from upstream!
	now = now.Add(1 * time.Second)
	bFresh, err := h.FetchForStat(mf, "s", "records://status")
	if err != nil {
		t.Fatalf("fresh Stat failed: %v", err)
	}
	if string(bFresh) == string(b1) {
		t.Fatalf("expected refreshed payload after TTL expiry, still got %q", bFresh)
	}
}

func TestSentinelHydratorRefreshesExpiredGatewayTokenOn401(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer fresh-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"expired"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"contents": []map[string]string{
				{"uri": "records://status", "text": "live-after-refresh"},
			},
		})
	}))
	defer srv.Close()

	h := NewSentinelHydrator(srv.URL, "expired-token", time.Second)
	h.SetTokenRefresher(func() (string, error) {
		return "fresh-token", nil
	})
	mf := &CatalogManifest{Bundle: "b", GatewayURL: srv.URL}

	data, err := h.FetchForStat(mf, "s", "records://status")
	if err != nil {
		t.Fatalf("expected automatic retry after 401 refresh, got error: %v", err)
	}
	if string(data) != "live-after-refresh\n" {
		t.Fatalf("unexpected payload: %q", string(data))
	}
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls (initial 401 + retry), got %d", calls.Load())
	}
}
