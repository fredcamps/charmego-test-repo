package webui

import (
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	pb "github.com/fredcamps/charmego/internal/server/gen/charmego/v1"
)

const (
	csrfHeader   = "X-CharmeGo-UI"
	maxLoginBody = 1 << 16
)

// Handler is the web backend; it implements [http.Handler].
type Handler struct {
	opts       Options
	conn       *grpc.ClientConn
	aead       cipher.AEAD
	auth       pb.AuthServiceClient
	control    pb.ControlServiceClient
	definition pb.DefinitionServiceClient
	log        *slog.Logger
	mux        *http.ServeMux
	hub        *hub

	closeOnce sync.Once
	done      chan struct{}
}

// New builds a Handler that calls CharmeGo over conn.
func New(opts Options, conn *grpc.ClientConn) (*Handler, error) {
	if len(opts.SessionKey) != sessionKeyLen {
		return nil, fmt.Errorf("session key must be %d bytes", sessionKeyLen)
	}
	aead, err := newGCM(opts.SessionKey)
	if err != nil {
		return nil, err
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Log == nil {
		opts.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if opts.StaticDir != "" {
		fi, err := os.Stat(opts.StaticDir)
		if err != nil {
			return nil, fmt.Errorf("static dir: %w", err)
		}
		if !fi.IsDir() {
			return nil, fmt.Errorf("static dir %q is not a directory", opts.StaticDir)
		}
	}
	h := &Handler{
		opts: opts, conn: conn, aead: aead, log: opts.Log,
		auth: pb.NewAuthServiceClient(conn), control: pb.NewControlServiceClient(conn),
		definition: pb.NewDefinitionServiceClient(conn),
		mux:        http.NewServeMux(), done: make(chan struct{}),
		hub: newHub(conn, idleLinger, opts.Log),
	}
	h.mux.HandleFunc("POST /api/v1/login", h.handleLogin)
	h.mux.HandleFunc("POST /api/v1/logout", h.handleLogout)
	h.mux.HandleFunc("GET /api/v1/session", h.handleSession)
	h.mux.HandleFunc("/api/v1/rpc/{service}/{method}", h.handleRPC)
	h.mux.HandleFunc("GET /api/v1/events", h.handleEvents)
	h.mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSONError(w, codes.NotFound, "no such endpoint")
	})
	if opts.StaticDir != "" {
		h.mux.HandleFunc("/", h.handleStatic)
	}
	return h, nil
}

// handleStatic serves files from StaticDir. A GET for a path without a file
// extension that matches no file gets index.html (client-side routes).
func (h *Handler) handleStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	rel := path.Clean("/" + r.URL.Path)
	name := filepath.Join(h.opts.StaticDir, filepath.FromSlash(rel))
	if fi, err := os.Stat(name); err != nil || fi.IsDir() {
		if path.Ext(rel) != "" {
			http.NotFound(w, r)
			return
		}
		name = filepath.Join(h.opts.StaticDir, "index.html")
	}
	f, err := os.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}
	if filepath.Base(name) == "index.html" {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeContent(w, r, filepath.Base(name), fi.ModTime(), f)
}

const contentSecurityPolicy = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

// Close ends upstream streams and SSE clients.
func (h *Handler) Close() {
	h.closeOnce.Do(func() {
		close(h.done)
		h.hub.close()
	})
}

func (h *Handler) now() time.Time { return h.opts.Now() }

type statusWriter struct {
	http.ResponseWriter
	status int
	user   string // set by handlers that learn the user (login)
}

// logUser records the username for the request log line.
func logUser(w http.ResponseWriter, user string) {
	if sw, ok := w.(*statusWriter); ok {
		sw.user = user
	}
}

func (w *statusWriter) WriteHeader(c int) {
	if w.status == 0 {
		w.status = c
	}
	w.ResponseWriter.WriteHeader(c)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// ServeHTTP applies the CSRF check and request logging, then routes.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	sw := &statusWriter{ResponseWriter: w}
	hd := sw.Header()
	hd.Set("X-Content-Type-Options", "nosniff")
	hd.Set("Referrer-Policy", "same-origin")
	hd.Set("X-Frame-Options", "DENY")
	hd.Set("Content-Security-Policy", contentSecurityPolicy)
	if strings.HasPrefix(r.URL.Path, "/api/") {
		hd.Set("Cache-Control", "no-store")
	}
	if strings.HasPrefix(r.URL.Path, "/api/") && !(r.Method == http.MethodGet && r.URL.Path == "/api/v1/events") &&
		r.Header.Get(csrfHeader) != "1" {
		writeJSON(sw, http.StatusForbidden, apiError{Code: "PERMISSION_DENIED", Message: "missing X-CharmeGo-UI header"})
	} else {
		h.mux.ServeHTTP(sw, r)
	}
	user := sw.user
	if s, ok := h.sessionFrom(r); ok {
		user = s.Username
	}
	if sw.status == 0 {
		sw.status = http.StatusOK
	}
	h.log.Info("request", "method", r.Method, "path", r.URL.Path, "status", sw.status,
		"duration", time.Since(start), "user", user)
}

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// codeName renders a gRPC code as UPPER_SNAKE.
func codeName(c codes.Code) string {
	var b strings.Builder
	for i, r := range c.String() {
		if i > 0 && unicode.IsUpper(r) {
			b.WriteByte('_')
		}
		b.WriteRune(unicode.ToUpper(r))
	}
	return b.String()
}

func httpStatus(c codes.Code) int {
	switch c {
	case codes.InvalidArgument:
		return http.StatusBadRequest
	case codes.Unauthenticated:
		return http.StatusUnauthorized
	case codes.PermissionDenied:
		return http.StatusForbidden
	case codes.NotFound:
		return http.StatusNotFound
	case codes.AlreadyExists, codes.Aborted:
		return http.StatusConflict
	case codes.FailedPrecondition:
		return http.StatusPreconditionFailed
	case codes.ResourceExhausted:
		return http.StatusRequestEntityTooLarge
	case codes.Unavailable:
		return http.StatusServiceUnavailable
	}
	return http.StatusInternalServerError
}

// writeError maps err to the JSON error body and HTTP status. An
// UNAUTHENTICATED answer also clears the session cookie.
func (h *Handler) writeError(w http.ResponseWriter, err error) { h.writeErr(w, err, true) }

func (h *Handler) writeErr(w http.ResponseWriter, err error, clear bool) {
	st, _ := status.FromError(err)
	c := st.Code()
	if errors.Is(err, context.DeadlineExceeded) && c == codes.Unknown {
		c = codes.Unavailable
	}
	if c == codes.Unauthenticated && clear {
		h.clearCookie(w)
	}
	writeJSON(w, httpStatus(c), apiError{Code: codeName(c), Message: st.Message()})
}

func bearer(ctx context.Context, token string) context.Context {
	return metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
}

type sessionBody struct {
	Username  string `json:"username"`
	Superuser bool   `json:"superuser"`
	ExpiresAt int64  `json:"expiresAt"`
}

func (h *Handler) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxLoginBody)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, apiError{Code: "INVALID_ARGUMENT", Message: "malformed login body"})
		return
	}
	resp, err := h.auth.Login(r.Context(), &pb.LoginRequest{Username: req.Username, Password: req.Password})
	if err != nil {
		h.writeErr(w, err, false) // a failed login leaves any existing cookie alone
		return
	}
	// Only superusers may list users.
	_, err = h.control.ListUsers(bearer(r.Context(), resp.GetToken()), &pb.ListUsersRequest{})
	superuser := err == nil
	if err != nil && status.Code(err) != codes.PermissionDenied {
		h.writeError(w, err)
		return
	}
	s := session{Token: resp.GetToken(), Username: req.Username, Superuser: superuser, ExpiresAt: time.Unix(resp.GetExpiresAt(), 0)}
	if err := h.setCookie(w, s); err != nil {
		writeJSON(w, http.StatusInternalServerError, apiError{Code: "INTERNAL", Message: "cannot create session"})
		return
	}
	logUser(w, s.Username)
	writeJSON(w, http.StatusOK, sessionBody{s.Username, s.Superuser, resp.GetExpiresAt()})
}

func (h *Handler) handleLogout(w http.ResponseWriter, r *http.Request) {
	if s, ok := h.sessionFrom(r); ok {
		_, _ = h.auth.Logout(bearer(r.Context(), s.Token), &pb.LogoutRequest{})
	}
	h.clearCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) handleSession(w http.ResponseWriter, r *http.Request) {
	s, ok := h.sessionFrom(r)
	if !ok {
		h.clearCookie(w)
		writeJSON(w, http.StatusUnauthorized, apiError{Code: "UNAUTHENTICATED", Message: "no valid session"})
		return
	}
	// Confirm the token upstream: it dies with a CharmeGo restart, a logout
	// elsewhere or a deleted user, none of which the cookie knows about.
	// ListDatabases needs only a valid session (it filters by grants).
	if _, err := h.definition.ListDatabases(bearer(r.Context(), s.Token), &pb.ListDatabasesRequest{}); err != nil {
		h.writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sessionBody{s.Username, s.Superuser, s.ExpiresAt.Unix()})
}
