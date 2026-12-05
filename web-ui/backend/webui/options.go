// Package webui is the HTTP backend of the CharmeGo web UI. It sits between
// browsers and a CharmeGo gRPC server and calls the server with each logged-in
// user's own token, kept in an encrypted cookie.
package webui

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"time"
)

// Options configures the backend.
type Options struct {
	Listen, Upstream, StaticDir string
	SessionKey                  []byte // 32 bytes
	TLSCert, TLSKey             string
	SecureCookie                bool
	Log                         *slog.Logger
	Now                         func() time.Time // tests; default time.Now
}

const sessionKeyLen = 32

// ParseOptions reads flags from args, falling back to environment variables
// (through getenv) and then to defaults. The returned warnings are meant to be
// logged by the caller.
func ParseOptions(args []string, getenv func(string) string) (Options, []string, error) {
	env := func(name, def string) string {
		if getenv != nil {
			if v, ok := lookup(getenv, name); ok {
				return v
			}
		}
		return def
	}
	var o Options
	var keyArg string
	var secure bool
	secureSet := false
	fs := flag.NewFlagSet("charmego-webui", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&o.Listen, "listen", env("CHARMEGO_WEBUI_LISTEN", "127.0.0.1:8080"), "address to listen on")
	fs.StringVar(&o.Upstream, "charmego", env("CHARMEGO_WEBUI_UPSTREAM", "127.0.0.1:9090"), "CharmeGo gRPC address")
	fs.StringVar(&o.StaticDir, "static-dir", env("CHARMEGO_WEBUI_STATIC", "web-ui/frontend/dist"), "frontend directory (empty disables)")
	fs.StringVar(&keyArg, "session-key", env("CHARMEGO_WEBUI_SESSION_KEY", ""), "32-byte base64 session key")
	fs.StringVar(&o.TLSCert, "tls-cert", "", "TLS certificate file")
	fs.StringVar(&o.TLSKey, "tls-key", "", "TLS key file")
	fs.BoolFunc("secure-cookie", "mark the session cookie Secure (default on with TLS)", func(s string) error {
		v := true
		if s != "" {
			switch s {
			case "true", "1", "t", "T", "TRUE", "True":
			case "false", "0", "f", "F", "FALSE", "False":
				v = false
			default:
				return fmt.Errorf("invalid boolean %q", s)
			}
		}
		secure, secureSet = v, true
		return nil
	})
	if err := fs.Parse(args); err != nil {
		return Options{}, nil, err
	}
	if (o.TLSCert == "") != (o.TLSKey == "") {
		return Options{}, nil, errors.New("-tls-cert and -tls-key must be set together")
	}
	if secureSet {
		o.SecureCookie = secure
	} else {
		o.SecureCookie = o.TLSCert != ""
	}

	var warnings []string
	if keyArg == "" {
		o.SessionKey = make([]byte, sessionKeyLen)
		if _, err := rand.Read(o.SessionKey); err != nil {
			return Options{}, nil, err
		}
		warnings = append(warnings, "no session key configured: using a random key, sessions will not survive a restart")
	} else {
		key, err := decodeKey(keyArg)
		if err != nil {
			return Options{}, nil, err
		}
		o.SessionKey = key
	}
	return o, warnings, nil
}

// lookup treats an unset and an empty variable alike except that it reports
// set-but-empty, so CHARMEGO_WEBUI_STATIC="" can disable static serving.
func lookup(getenv func(string) string, name string) (string, bool) {
	v := getenv(name)
	if v == "" {
		return "", false
	}
	return v, true
}

func decodeKey(s string) ([]byte, error) {
	key, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		key, err = base64.RawStdEncoding.DecodeString(s)
	}
	if err != nil {
		return nil, errors.New("session key is not valid base64")
	}
	if len(key) != sessionKeyLen {
		return nil, fmt.Errorf("session key must be %d bytes, got %d", sessionKeyLen, len(key))
	}
	return key, nil
}
