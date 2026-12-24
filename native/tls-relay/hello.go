package main

import (
	"crypto/tls"
	"crypto/x509"
)

// http2CipherSuites are the TLS 1.2 suites HTTP/2 permits (RFC 7540,
// appendix A, forbids the CBC ones). crypto/tls writes them in its own
// preference order and appends the TLS 1.3 suites, so an h2 hello carries
// c02b c02f c02c c030 cca9 cca8 1301 1302 1303 on hardware with AES-GCM support.
var http2CipherSuites = []uint16{
	tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
	tls.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
	tls.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384,
	tls.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
	tls.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256,
	tls.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256,
}

// http1CipherSuites add the ECDHE CBC suites, so an HTTP/1.1 hello carries
// c02b c02f c02c c030 cca9 cca8 c009 c013 c00a c014 1301 1302 1303.
var http1CipherSuites = append(append([]uint16{}, http2CipherSuites...),
	tls.TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA,
	tls.TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA,
	tls.TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA,
	tls.TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA,
)

// helloGroups are the supported groups in the order crypto/tls offers them;
// the first (a post-quantum hybrid) also carries the X25519 key share.
var helloGroups = []tls.CurveID{
	tls.X25519MLKEM768,
	tls.SecP256r1MLKEM768,
	tls.SecP384r1MLKEM1024,
	tls.X25519,
	tls.CurveP256,
	tls.CurveP384,
	tls.CurveP521,
}

// protocolHTTP1 and protocolHTTP2 are the application protocols a connection
// can ask for; the hello offers exactly the one asked for in its ALPN.
const (
	protocolHTTP1 = "http/1.1"
	protocolHTTP2 = "h2"
)

// helloCipherSuites are the TLS 1.2 suites offered for each protocol.
var helloCipherSuites = map[string][]uint16{
	protocolHTTP1: http1CipherSuites,
	protocolHTTP2: http2CipherSuites,
}

// clientConfig is the TLS configuration of a relayed connection speaking
// protocol, or nil for a protocol the relay does not offer. The extensions of
// the hello follow from it: server_name, ec_point_formats, renegotiation_info,
// extended_master_secret, signed_certificate_timestamp, status_request,
// supported_groups, signature_algorithms, signature_algorithms_cert, ALPN,
// supported_versions, key_share. No session cache is kept, so no session
// ticket, pre-shared key or PSK modes extension is offered and every
// connection performs a full handshake. signature_algorithms_cert carries the
// three ML-DSA schemes as signature_algorithms does: the build takes out the
// toolchain's exclusion of them (scripts/build-native-tls-relay.ts).
func clientConfig(serverName string, roots *x509.CertPool, protocol string) *tls.Config {
	suites, offered := helloCipherSuites[protocol]
	if !offered {
		return nil
	}
	return &tls.Config{
		ServerName:             serverName,
		RootCAs:                roots,
		NextProtos:             []string{protocol},
		MinVersion:             tls.VersionTLS12,
		MaxVersion:             tls.VersionTLS13,
		CipherSuites:           suites,
		CurvePreferences:       helloGroups,
		SessionTicketsDisabled: true,
	}
}
