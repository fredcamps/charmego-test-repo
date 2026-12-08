package store

import (
	"slices"
	"strconv"
	"sync"
	"testing"
)

func ids(recs []Record) []string {
	out := make([]string, len(recs))
	for i, r := range recs {
		out[i] = r.ID
	}
	return out
}

func TestPageAfter(t *testing.T) {
	keys := []int{9, 3, 7, 1, 8, 2, 6}
	got := pageAfter(slices.Values(keys), 2, true, 3)
	if !slices.Equal(got, []int{3, 6, 7}) {
		t.Fatalf("pageAfter = %v", got)
	}
	got = pageAfter(slices.Values(keys), 0, false, 100)
	if !slices.Equal(got, []int{1, 2, 3, 6, 7, 8, 9}) {
		t.Fatalf("pageAfter all = %v", got)
	}
}

func TestList_pagesInIDOrder(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s := openStore(t, cfg)
			order, want := []string{"b", "a", "c"}, [][]string{{"a", "b"}, {"c"}}
			if !isGraph(cfg.Engine) {
				order, want = []string{"10", "2", "33"}, [][]string{{"2", "10"}, {"33"}}
			}
			for i, id := range order {
				mustOK(t, s.Insert(record(cfg.Engine, id, float32(i), map[string]string{"k": id})))
			}
			page, err := s.List("", 2)
			mustOK(t, err)
			if !slices.Equal(ids(page), want[0]) {
				t.Fatalf("page 1 = %v, want %v", ids(page), want[0])
			}
			page, err = s.List(page[1].ID, 2)
			mustOK(t, err)
			if !slices.Equal(ids(page), want[1]) {
				t.Fatalf("page 2 = %v, want %v", ids(page), want[1])
			}
			if page[0].Metadata["k"] != page[0].ID {
				t.Fatalf("metadata = %v", page[0].Metadata)
			}
			page[0].Metadata["k"] = "changed"
			got, err := s.Get(page[0].ID)
			mustOK(t, err)
			if got.Metadata["k"] != got.ID {
				t.Fatal("List returned stored metadata, not a copy")
			}
		})
	}
}

func TestList_emptyStore(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			recs, err := openStore(t, cfg).List("", 10)
			mustOK(t, err)
			if recs == nil || len(recs) != 0 {
				t.Fatalf("List = %#v, want empty non-nil slice", recs)
			}
		})
	}
}

func TestList_invalid(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s := openStore(t, cfg)
			_, err := s.List("", 0)
			mustErr(t, err, ErrInvalid)
			_, err = s.List("", 1001)
			mustErr(t, err, ErrInvalid)
			if !isGraph(cfg.Engine) {
				_, err = s.List("x", 10)
				mustErr(t, err, ErrInvalid)
			}
		})
	}
}

func TestList_closed(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s := openStore(t, cfg)
			mustOK(t, s.Close())
			_, err := s.List("", 10)
			mustErr(t, err, ErrClosed)
		})
	}
}

func TestList_concurrentWrites(t *testing.T) {
	for _, cfg := range engines(t) {
		t.Run(cfg.Name, func(t *testing.T) {
			s := openStore(t, cfg)
			id := func(n int) string { return strconv.Itoa(1000 + n) } // fixed width: numeric and string order agree
			stable := map[string]bool{}
			for n := 0; n < 100; n += 2 {
				mustOK(t, s.Insert(record(cfg.Engine, id(n), float32(n), nil)))
				stable[id(n)] = true
			}

			stop := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(1)
			go func() { // churn the odd IDs, never the stable even ones
				defer wg.Done()
				for round := 0; ; round++ {
					for n := 1; n < 100; n += 2 {
						select {
						case <-stop:
							return
						default:
						}
						if round%2 == 0 {
							_ = s.Insert(record(cfg.Engine, id(n), float32(n), nil))
						} else {
							_ = s.Delete(id(n))
						}
					}
				}
			}()

			for pass := 0; pass < 20; pass++ {
				seen := map[string]bool{}
				after, last := "", ""
				for {
					page, err := s.List(after, 7)
					mustOK(t, err)
					for _, r := range page {
						if seen[r.ID] {
							t.Fatalf("id %s returned twice", r.ID)
						}
						if r.ID <= last {
							t.Fatalf("id %s not after %s", r.ID, last)
						}
						seen[r.ID], last = true, r.ID
					}
					if len(page) < 7 {
						break
					}
					after = last
				}
				for want := range stable {
					if !seen[want] {
						t.Fatalf("stable id %s missing", want)
					}
				}
			}
			close(stop)
			wg.Wait()
		})
	}
}
