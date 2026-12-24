// Command tls-relay opens TLS connections on behalf of the otherside cli and
// relays their plaintext over loopback, so the TLS handshake is Go's.
//
// The cli starts one relay per process. The relay listens on an ephemeral
// loopback port, prints {"port":N} on stdout, and exits when its stdin closes
// (the cli is gone). Each loopback connection carries one TLS connection: the
// cli writes one JSON line naming the target, the relay answers one JSON line,
// and from then on bytes pass through unchanged in both directions.
package main

import (
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
)

// tokenVariable names the environment variable carrying the secret every
// loopback connection must present before the relay dials anything.
const tokenVariable = "OTHERSIDE_TLS_RELAY_TOKEN"

// extraRootsVariable names the PEM bundle the cli's runtime also trusts.
const extraRootsVariable = "NODE_EXTRA_CA_CERTS"

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "tls-relay:", err)
		os.Exit(1)
	}
}

func run() error {
	token := os.Getenv(tokenVariable)
	if token == "" {
		return fmt.Errorf("%s is not set", tokenVariable)
	}
	roots := trustedRoots(os.Getenv(extraRootsVariable))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	ready := struct {
		Port int `json:"port"`
	}{Port: listener.Addr().(*net.TCPAddr).Port}
	if err := json.NewEncoder(os.Stdout).Encode(ready); err != nil {
		return err
	}
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}()
	for {
		local, err := listener.Accept()
		if err != nil {
			return err
		}
		go serve(local, token, roots)
	}
}

// trustedRoots returns nil (the platform's roots, as any Go client) unless the
// cli was told to trust an extra bundle; then the bundle joins the platform
// roots. A bundle that cannot be read is skipped with a warning, as the cli's
// own runtime skips it.
func trustedRoots(bundlePath string) *x509.CertPool {
	if bundlePath == "" {
		return nil
	}
	pem, err := os.ReadFile(bundlePath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "tls-relay: ignoring %s: %v\n", extraRootsVariable, err)
		return nil
	}
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pem) {
		fmt.Fprintf(os.Stderr, "tls-relay: ignoring %s: no PEM certificate\n", extraRootsVariable)
		return nil
	}
	return pool
}
