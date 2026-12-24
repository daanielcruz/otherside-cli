package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

// maxTargetLine bounds the JSON line naming a connection's target.
const maxTargetLine = 16 << 10

// proxyConnectTimeout bounds the proxy's answer to CONNECT.
const proxyConnectTimeout = time.Minute

// target is the line the cli writes first on a loopback connection.
type target struct {
	Token string `json:"token"`
	Host  string `json:"host"`
	Port  int    `json:"port"`
	// Proxy is an http:// proxy URL to tunnel through with CONNECT, or empty.
	Proxy string `json:"proxy"`
	// Protocol is the application protocol the connection will speak:
	// "http/1.1" (also when empty) or "h2".
	Protocol string `json:"protocol"`
}

// answer is the line the relay writes back: ok, or an error with the socket
// error code the cli classifies.
type answer struct {
	OK    bool   `json:"ok,omitempty"`
	Error string `json:"error,omitempty"`
	Code  string `json:"code,omitempty"`
}

// serve carries one TLS connection for one loopback connection. Closing the
// loopback connection at any point (the cli cancelled) abandons the dial or
// closes the TLS connection.
func serve(local net.Conn, token string, roots *x509.CertPool) {
	defer local.Close()
	fromCli := bufio.NewReaderSize(local, 32<<10)
	want, err := readTarget(fromCli)
	if err != nil || subtle.ConstantTimeCompare([]byte(want.Token), []byte(token)) != 1 {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// The cli writes nothing until it reads the answer, so the first byte
	// or EOF here is either the request or the cli giving up.
	cliMoved := make(chan error, 1)
	go func() {
		_, err := fromCli.Peek(1)
		cliMoved <- err
		if err != nil {
			cancel()
		}
	}()
	remote, err := dial(ctx, want, roots)
	if err != nil {
		writeAnswer(local, failure(err))
		return
	}
	defer remote.Close()
	if writeAnswer(local, answer{OK: true}) != nil || <-cliMoved != nil {
		return
	}
	go func() {
		_, _ = io.Copy(remote, fromCli)
		remote.Close()
		local.Close()
	}()
	_, _ = io.Copy(local, remote)
}

func readTarget(r *bufio.Reader) (target, error) {
	var line []byte
	for {
		part, more, err := r.ReadLine()
		if err != nil {
			return target{}, err
		}
		line = append(line, part...)
		if len(line) > maxTargetLine {
			return target{}, errors.New("target line too long")
		}
		if !more {
			break
		}
	}
	var t target
	err := json.Unmarshal(line, &t)
	return t, err
}

func writeAnswer(local net.Conn, a answer) error {
	line, err := json.Marshal(a)
	if err != nil {
		return err
	}
	_, err = local.Write(append(line, '\n'))
	return err
}

// dial opens the TCP connection (directly or through the proxy's CONNECT
// tunnel) and completes the TLS handshake.
func dial(ctx context.Context, t target, roots *x509.CertPool) (*tls.Conn, error) {
	protocol := t.Protocol
	if protocol == "" {
		protocol = protocolHTTP1
	}
	config := clientConfig(t.Host, roots, protocol)
	if config == nil {
		return nil, fmt.Errorf("unsupported protocol %q", t.Protocol)
	}
	address := net.JoinHostPort(t.Host, strconv.Itoa(t.Port))
	var dialer net.Dialer
	var raw net.Conn
	var err error
	if t.Proxy == "" {
		raw, err = dialer.DialContext(ctx, "tcp", address)
	} else {
		raw, err = tunnel(ctx, &dialer, t.Proxy, address)
	}
	if err != nil {
		return nil, err
	}
	conn := tls.Client(raw, config)
	if err := conn.HandshakeContext(ctx); err != nil {
		raw.Close()
		return nil, err
	}
	// The cli speaks HTTP/2 only to a server that chose it; an HTTP/1.1
	// server may choose nothing.
	if protocol == protocolHTTP2 && conn.ConnectionState().NegotiatedProtocol != protocolHTTP2 {
		conn.Close()
		return nil, fmt.Errorf("the server did not accept %s", protocolHTTP2)
	}
	return conn, nil
}

// tunnel asks an HTTP proxy for a CONNECT tunnel to address. The request is
// net/http's own: CONNECT, Host, User-Agent: Go-http-client/1.1, and
// Proxy-Authorization when the proxy URL carries credentials.
func tunnel(ctx context.Context, dialer *net.Dialer, proxyAddress, address string) (net.Conn, error) {
	proxy, err := url.Parse(proxyAddress)
	if err != nil {
		return nil, err
	}
	if proxy.Scheme != "http" {
		return nil, fmt.Errorf("unsupported proxy scheme %q", proxy.Scheme)
	}
	proxyHost := proxy.Host
	if proxy.Port() == "" {
		proxyHost = net.JoinHostPort(proxy.Hostname(), "80")
	}
	conn, err := dialer.DialContext(ctx, "tcp", proxyHost)
	if err != nil {
		return nil, err
	}
	header := make(http.Header)
	if user := proxy.User; user != nil {
		password, _ := user.Password()
		credentials := base64.StdEncoding.EncodeToString([]byte(user.Username() + ":" + password))
		header.Set("Proxy-Authorization", "Basic "+credentials)
	}
	request := &http.Request{
		Method: http.MethodConnect,
		URL:    &url.URL{Opaque: address},
		Host:   address,
		Header: header,
	}
	connectCtx, cancel := context.WithTimeout(ctx, proxyConnectTimeout)
	defer cancel()
	stop := context.AfterFunc(connectCtx, func() { conn.Close() })
	defer stop()
	if err := request.Write(conn); err != nil {
		conn.Close()
		return nil, contextError(connectCtx, err)
	}
	reply := bufio.NewReader(conn)
	response, err := http.ReadResponse(reply, request)
	if err != nil {
		conn.Close()
		return nil, contextError(connectCtx, err)
	}
	if response.StatusCode != http.StatusOK {
		conn.Close()
		return nil, fmt.Errorf("proxy CONNECT failed (%d)", response.StatusCode)
	}
	if reply.Buffered() > 0 {
		conn.Close()
		return nil, errors.New("proxy sent bytes before the TLS handshake")
	}
	return conn, nil
}

func contextError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// Windows reports socket errors under numbers of its own, which match none of the
// syscall names the switch in errorCode compares with.
var windowsSocketCodes = map[syscall.Errno]string{
	10051: "ENETUNREACH",
	10054: "ECONNRESET",
	10060: "ETIMEDOUT",
	10061: "ECONNREFUSED",
	10065: "EHOSTUNREACH",
}

// failure names an error with the socket error code the cli classifies.
func failure(err error) answer {
	return answer{Error: err.Error(), Code: errorCode(err)}
}

func errorCode(err error) string {
	var dnsError *net.DNSError
	var hostnameError x509.HostnameError
	var authorityError x509.UnknownAuthorityError
	var invalidError x509.CertificateInvalidError
	var verificationError *tls.CertificateVerificationError
	var socketError syscall.Errno
	if runtime.GOOS == "windows" && errors.As(err, &socketError) {
		if code, known := windowsSocketCodes[socketError]; known {
			return code
		}
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, syscall.ETIMEDOUT):
		return "ETIMEDOUT"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "ECONNREFUSED"
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "ECONNRESET"
	case errors.Is(err, syscall.EPIPE):
		return "EPIPE"
	case errors.Is(err, syscall.EHOSTUNREACH):
		return "EHOSTUNREACH"
	case errors.Is(err, syscall.ENETUNREACH):
		return "ENETUNREACH"
	case errors.As(err, &dnsError):
		if dnsError.IsTemporary {
			return "EAI_AGAIN"
		}
		return "ENOTFOUND"
	case errors.As(err, &hostnameError):
		return "ERR_TLS_CERT_ALTNAME_INVALID"
	case errors.As(err, &invalidError) && invalidError.Reason == x509.Expired:
		return "CERT_HAS_EXPIRED"
	case errors.As(err, &authorityError), errors.As(err, &verificationError):
		return "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
	}
	return ""
}
