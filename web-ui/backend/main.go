// Command backend is the CharmeGo web UI backend: it serves the frontend,
// a JSON API and live events, and calls CharmeGo over gRPC with each user's
// own token. Run it with `go run ./web-ui/backend`; see docs/WEBUI.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"github.com/fredcamps/charmego/web-ui/backend/webui"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(log); err != nil {
		log.Error("web backend failed", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	opts, warnings, err := webui.ParseOptions(os.Args[1:], os.LookupEnv)
	if err != nil {
		return err
	}
	for _, w := range warnings {
		log.Warn(w)
	}
	opts.Log = log

	// TODO: TLS to CharmeGo (see TODO_LIST.md).
	conn, err := grpc.NewClient(opts.Upstream,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(64<<20)))
	if err != nil {
		return err
	}
	defer conn.Close()

	handler, err := webui.New(opts, conn)
	if err != nil {
		return err
	}
	srv := &http.Server{Addr: opts.Listen, Handler: handler, ReadHeaderTimeout: 10 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", opts.Listen, "upstream", opts.Upstream, "tls", opts.TLSCert != "")
		if opts.TLSCert != "" {
			errc <- srv.ListenAndServeTLS(opts.TLSCert, opts.TLSKey)
		} else {
			errc <- srv.ListenAndServe()
		}
	}()

	select {
	case err := <-errc:
		handler.Close()
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	handler.Close() // ends SSE streams so Shutdown can finish
	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutCtx); err != nil {
		return err
	}
	if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
