#!/usr/bin/env bash
# Trust this temporary CA only in the disposable iPhone simulator.
set -euo pipefail
umask 077
mkdir -p "$1"
cd "$1"
cat > openssl.cnf <<'CONFIG'
[req]
distinguished_name = subject
prompt = no
[subject]
CN = Passenger simulator fixture
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign
subjectKeyIdentifier = hash
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1,DNS:localhost
CONFIG
openssl ecparam -name prime256v1 -genkey -noout -out ca.key
openssl req -new -x509 -config openssl.cnf -extensions ca -sha256 -days 1 -key ca.key -out ca.pem
openssl ecparam -name prime256v1 -genkey -noout -out server.key
openssl req -new -config openssl.cnf -subj "/CN=localhost" -key server.key -out server.csr
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -extfile openssl.cnf -extensions server -sha256 -days 1 -out server.pem
rm -f ca.key server.csr
