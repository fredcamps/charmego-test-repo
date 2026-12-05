package webui

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func envOf(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

func TestParseOptions_defaultsEnvAndFlags(t *testing.T) {
	key := bytes.Repeat([]byte{1}, 32)
	key2 := bytes.Repeat([]byte{2}, 32)
	enc := func(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

	// Defaults, missing key -> random key plus a warning.
	o, warns, err := ParseOptions(nil, envOf(nil))
	if err != nil {
		t.Fatal(err)
	}
	if o.Listen != "127.0.0.1:8080" || o.Upstream != "127.0.0.1:9090" || o.StaticDir != "web-ui/frontend/dist" {
		t.Fatalf("defaults = %+v", o)
	}
	if len(o.SessionKey) != 32 || len(warns) != 1 || o.SecureCookie {
		t.Fatalf("key len %d, warnings %v, secure %v", len(o.SessionKey), warns, o.SecureCookie)
	}
	o2, _, _ := ParseOptions(nil, envOf(nil))
	if bytes.Equal(o.SessionKey, o2.SessionKey) {
		t.Fatal("random keys repeat")
	}

	// Env beats default.
	env := envOf(map[string]string{
		"CHARMEGO_WEBUI_LISTEN": ":1", "CHARMEGO_WEBUI_UPSTREAM": "u:2",
		"CHARMEGO_WEBUI_STATIC": "", "CHARMEGO_WEBUI_SESSION_KEY": enc(key),
	})
	o, warns, err = ParseOptions(nil, env)
	if err != nil || len(warns) != 0 {
		t.Fatalf("err %v warns %v", err, warns)
	}
	if o.Listen != ":1" || o.Upstream != "u:2" || !bytes.Equal(o.SessionKey, key) {
		t.Fatalf("env = %+v", o)
	}
	if o.StaticDir != "" {
		t.Fatalf("set-but-empty CHARMEGO_WEBUI_STATIC must disable static serving, got %q", o.StaticDir)
	}

	// Empty static from env disables, flag beats env.
	env = envOf(map[string]string{"CHARMEGO_WEBUI_STATIC": "x", "CHARMEGO_WEBUI_LISTEN": ":1", "CHARMEGO_WEBUI_SESSION_KEY": enc(key)})
	o, _, err = ParseOptions([]string{"-listen", ":3", "-charmego", "h:4", "-static-dir", "", "-session-key", enc(key2)}, env)
	if err != nil {
		t.Fatal(err)
	}
	if o.Listen != ":3" || o.Upstream != "h:4" || o.StaticDir != "" || !bytes.Equal(o.SessionKey, key2) {
		t.Fatalf("flags = %+v", o)
	}

	// TLS turns Secure on by default; explicit flag wins.
	o, _, err = ParseOptions([]string{"-tls-cert", "c", "-tls-key", "k"}, envOf(nil))
	if err != nil || !o.SecureCookie || o.TLSCert != "c" || o.TLSKey != "k" {
		t.Fatalf("tls = %+v, %v", o, err)
	}
	o, _, err = ParseOptions([]string{"-tls-cert", "c", "-tls-key", "k", "-secure-cookie=false"}, envOf(nil))
	if err != nil || o.SecureCookie {
		t.Fatalf("secure override = %+v, %v", o, err)
	}
	o, _, err = ParseOptions([]string{"-secure-cookie"}, envOf(nil))
	if err != nil || !o.SecureCookie {
		t.Fatalf("secure flag = %+v, %v", o, err)
	}

	// Errors.
	for name, args := range map[string][]string{
		"bad base64":   {"-session-key", "!!!"},
		"short key":    {"-session-key", enc(key[:16])},
		"cert no key":  {"-tls-cert", "c"},
		"key no cert":  {"-tls-key", "k"},
		"unknown flag": {"-nope"},
	} {
		if _, _, err := ParseOptions(args, envOf(nil)); err == nil {
			t.Errorf("%s: want error", name)
		}
	}
	if _, _, err := ParseOptions(nil, envOf(map[string]string{"CHARMEGO_WEBUI_SESSION_KEY": "%%"})); err == nil {
		t.Error("bad env key: want error")
	}
}
