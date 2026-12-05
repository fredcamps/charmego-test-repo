package webui

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"time"
)

const cookieName = "charmego_session"

// session is the data sealed into the session cookie.
type session struct {
	Token     string
	Username  string
	Superuser bool
	ExpiresAt time.Time
}

type sessionJSON struct {
	Token     string `json:"token"`
	Username  string `json:"username"`
	Superuser bool   `json:"superuser"`
	ExpiresAt int64  `json:"expiresAt"`
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// sealSession encrypts s with AES-256-GCM: base64url(nonce || ciphertext).
func (h *Handler) sealSession(s session) (string, error) {
	plain, err := json.Marshal(sessionJSON{s.Token, s.Username, s.Superuser, s.ExpiresAt.Unix()})
	if err != nil {
		return "", err
	}
	nonce := make([]byte, h.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(h.aead.Seal(nonce, nonce, plain, nil)), nil
}

// openSession decrypts a cookie value. It reports false for tampered, foreign,
// malformed or expired values.
func (h *Handler) openSession(cookie string) (session, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(cookie)
	if err != nil || len(raw) < h.aead.NonceSize()+h.aead.Overhead() {
		return session{}, false
	}
	n := h.aead.NonceSize()
	plain, err := h.aead.Open(nil, raw[:n], raw[n:], nil)
	if err != nil {
		return session{}, false
	}
	var j sessionJSON
	if json.Unmarshal(plain, &j) != nil || j.Token == "" {
		return session{}, false
	}
	s := session{Token: j.Token, Username: j.Username, Superuser: j.Superuser, ExpiresAt: time.Unix(j.ExpiresAt, 0)}
	if !h.now().Before(s.ExpiresAt) {
		return session{}, false
	}
	return s, true
}

// sessionFrom returns the session carried by the request cookie.
func (h *Handler) sessionFrom(r *http.Request) (session, bool) {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return session{}, false
	}
	return h.openSession(c.Value)
}

func (h *Handler) setCookie(w http.ResponseWriter, s session) error {
	v, err := h.sealSession(s)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: v, Path: "/", Expires: s.ExpiresAt,
		HttpOnly: true, Secure: h.opts.SecureCookie, SameSite: http.SameSiteStrictMode,
	})
	return nil
}

func (h *Handler) clearCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: "", Path: "/", MaxAge: -1, Expires: time.Unix(0, 0),
		HttpOnly: true, Secure: h.opts.SecureCookie, SameSite: http.SameSiteStrictMode,
	})
}
