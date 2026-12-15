package api

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type tlsFixture struct {
	root, serverCert, serverKey []byte
	client                      tls.Certificate
}

func makeTLSFixture(t *testing.T, serial int64) tlsFixture {
	t.Helper()
	key := func() *ecdsa.PrivateKey {
		pair, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return pair
	}
	now := time.Now()
	ca := &x509.Certificate{
		SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "test CA"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), IsCA: true,
		BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caKey := key()
	sign := func(cert, issuer *x509.Certificate, pub, signer *ecdsa.PrivateKey) []byte {
		der, err := x509.CreateCertificate(rand.Reader, cert, issuer, &pub.PublicKey, signer)
		if err != nil {
			t.Fatal(err)
		}
		return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	}
	makeLeaf := func(path string, usage x509.ExtKeyUsage) (certPEM, keyPEM []byte) {
		uri, err := url.Parse("spiffe://mymuse.local/" + path)
		if err != nil {
			t.Fatal(err)
		}
		private := key()
		cert := &x509.Certificate{
			SerialNumber: big.NewInt(serial*10 + int64(usage)), URIs: []*url.URL{uri},
			NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour),
			ExtKeyUsage: []x509.ExtKeyUsage{usage}, KeyUsage: x509.KeyUsageDigitalSignature,
			IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
		}
		raw, err := x509.MarshalECPrivateKey(private)
		if err != nil {
			t.Fatal(err)
		}
		return sign(cert, ca, private, caKey), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: raw})
	}
	cert, private := makeLeaf("runtime/infra", x509.ExtKeyUsageServerAuth)
	clientCert, clientKey := makeLeaf("runtime/api", x509.ExtKeyUsageClientAuth)
	client, err := tls.X509KeyPair(clientCert, clientKey)
	if err != nil {
		t.Fatal(err)
	}
	return tlsFixture{root: sign(ca, ca, caKey, caKey), serverCert: cert, serverKey: private, client: client}
}

func TestTLSRotationAppliesOnNextHandshake(t *testing.T) {
	old, fresh := makeTLSFixture(t, 1), makeTLSFixture(t, 2)
	dir := t.TempDir()
	cert, key, root := filepath.Join(dir, "svid.pem"), filepath.Join(dir, "key.pem"), filepath.Join(dir, "bundle.pem")
	write := func(fixture tlsFixture) {
		for path, pem := range map[string][]byte{cert: fixture.serverCert, key: fixture.serverKey, root: fixture.root} {
			if err := os.WriteFile(path, pem, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	write(old)
	cfg, err := TLSConfig(cert, key, root)
	if err != nil {
		t.Fatal(err)
	}
	handler := (&Server{requireSPIFFE: true}).identity(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	server := httptest.NewUnstartedServer(handler)
	server.TLS = cfg
	server.StartTLS()
	defer server.Close()

	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(old.root)
	pool.AppendCertsFromPEM(fresh.root)
	request := func(certificate tls.Certificate) (*http.Response, error) {
		client := &http.Client{
			Timeout: 2 * time.Second,
			Transport: &http.Transport{
				DisableKeepAlives: true,
				TLSClientConfig: &tls.Config{
					MinVersion: tls.VersionTLS13, RootCAs: pool,
					Certificates: []tls.Certificate{certificate},
				},
			},
		}
		return client.Get(server.URL + "/v1/credentials")
	}
	requires := func(certificate tls.Certificate, serial int64) {
		response, err := request(certificate)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		leaf := response.TLS.PeerCertificates[0]
		if response.StatusCode != http.StatusNoContent ||
			leaf.SerialNumber.Int64() != serial*10+int64(x509.ExtKeyUsageServerAuth) ||
			len(leaf.URIs) != 1 || leaf.URIs[0].String() != "spiffe://mymuse.local/runtime/infra" {
			t.Fatalf("unexpected peer certificate or status %d", response.StatusCode)
		}
	}
	requires(old.client, 1)
	write(fresh)
	requires(fresh.client, 2)
	if response, err := request(old.client); err == nil {
		response.Body.Close()
		t.Fatal("old client issuer remained trusted after bundle replacement")
	}
}
