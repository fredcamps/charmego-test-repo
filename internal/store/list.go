package store

import (
	"cmp"
	"errors"
	"fmt"
	"iter"
	"slices"
	"strconv"
)

// Limits of [Store.List].
const (
	minListLimit = 1
	maxListLimit = 1000
)

// checkListLimit returns [ErrInvalid] unless limit is within the List range.
func checkListLimit(limit int) error {
	if limit < minListLimit || limit > maxListLimit {
		return fmt.Errorf("%w: list limit %d is outside %d-%d", ErrInvalid, limit, minListLimit, maxListLimit)
	}
	return nil
}

// parseListAfter converts the after cursor of a vector engine: empty means
// from the start.
//
// Errors:
//   - [ErrInvalid] if after is neither empty nor a base-10 uint64.
func parseListAfter(after string) (id uint64, hasAfter bool, err error) {
	if after == "" {
		return 0, false, nil
	}
	id, err = strconv.ParseUint(after, 10, 64)
	if err != nil {
		return 0, false, fmt.Errorf("%w: list cursor must be a uint64, got %q", ErrInvalid, after)
	}
	return id, true, nil
}

// pageAfter selects the limit smallest keys greater than after (all keys if
// hasAfter is false), sorted ascending, with a bounded max-heap: O(n log
// limit) time and O(limit) space.
func pageAfter[K cmp.Ordered](keys iter.Seq[K], after K, hasAfter bool, limit int) []K {
	if limit <= 0 {
		return nil
	}
	heap := make([]K, 0, min(limit, 64)) // max-heap of the smallest keys so far
	for k := range keys {
		if hasAfter && k <= after {
			continue
		}
		switch {
		case len(heap) < limit:
			heap = append(heap, k)
			siftUp(heap, len(heap)-1)
		case k < heap[0]:
			heap[0] = k
			siftDown(heap, 0)
		}
	}
	slices.Sort(heap)
	return heap
}

func siftUp[K cmp.Ordered](h []K, i int) {
	for i > 0 {
		parent := (i - 1) / 2
		if h[parent] >= h[i] {
			return
		}
		h[parent], h[i] = h[i], h[parent]
		i = parent
	}
}

func siftDown[K cmp.Ordered](h []K, i int) {
	for {
		largest := i
		for _, c := range [2]int{2*i + 1, 2*i + 2} {
			if c < len(h) && h[c] > h[largest] {
				largest = c
			}
		}
		if largest == i {
			return
		}
		h[i], h[largest] = h[largest], h[i]
		i = largest
	}
}

// listRecords returns up to limit records in key order after the cursor.
// keys yields the current keys of the store and get reads one record; a key
// whose record vanished in between (a concurrent delete) is skipped and the
// page is refilled from the following keys, so a short page means the end.
func listRecords[K cmp.Ordered](keys func() (iter.Seq[K], error), after K, hasAfter bool, limit int, get func(K) (Record, error)) ([]Record, error) {
	out := make([]Record, 0, min(limit, 64))
	for len(out) < limit {
		seq, err := keys()
		if err != nil {
			return nil, err
		}
		page := pageAfter(seq, after, hasAfter, limit-len(out))
		if len(page) == 0 {
			break
		}
		for _, k := range page {
			rec, err := get(k)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return nil, err
			}
			out = append(out, rec)
		}
		after, hasAfter = page[len(page)-1], true
	}
	return out, nil
}
