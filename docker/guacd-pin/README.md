# Exclusive-pin guacd image

A guacd image whose FreeRDP accepts a remote desktop's TLS certificate only when it matches the configured SHA-256 fingerprint. With a pin set, a certificate that a trusted CA signed but that does not match is refused, and so is `ignore-cert=true`; stock guacd lets such a certificate through a wrong pin. The configured fingerprint is exclusive. A missing pin stays under FreeRDP's native behaviour, so the application refuses it and accepts only a single, strictly formed SHA-256 value.

## Build

From the repository root, download the pinned FreeRDP source into the build context, then build the image:

```sh
curl --fail --location --output docker/guacd-pin/freerdp-2.11.7.tar.gz https://codeload.github.com/FreeRDP/FreeRDP/tar.gz/refs/tags/2.11.7
docker build -t vcontrolhub/guacd:1.6.0-exclusive-pin-v1 docker/guacd-pin
```

The Dockerfile checks the archive against SHA-256 `22dbeeaad065e93f152d70e04ec8eeab08aa32c406a96be64f252526623625a4` before extracting it, and the base guacd image is pinned by digest. `harden-freerdp-pin.py` in this directory patches FreeRDP's `libfreerdp/crypto/tls.c` during the build; FreeRDP and WinPR are rebuilt against the base image's OpenSSL 1.1. Package repository dependencies are not snapshot-pinned, so a rebuild is not promised to give the same image ID.

## Verify

`test_tls_integration.py` generates a local test certificate, negotiates X.224/TLS with the real guacd and FreeRDP, and measures the post-TLS MCS connection data. It uses no real credentials, and it proves the session's certificate check, not a complete desktop login.

1. Run `python3 docker/guacd-pin/test_tls_integration.py --setup`.
2. Start a stock and a hardened test container with host networking and guacd bound to 127.0.0.1 on ports 4824 and 4823 (`-b 127.0.0.1 -l 4824`, not `-p`). Set `SSL_CERT_FILE=/test-ca.pem` and mount `/tmp/vch-pin-integration/cert.pem:/test-ca.pem:ro`; never reuse that CA mount in production.
3. Run the test script. Its server listens only on 127.0.0.1:3398, and it drains guacd's error and disconnect before each case, so that an automatic TLS reconnect cannot reach the next case.

A passing run reads:

- stock guacd, CA-trusted certificate, wrong pin, ignore=false: 427 post-TLS bytes (the upstream bypass);
- hardened guacd, the same certificate, correct pin: 427 bytes;
- hardened guacd, the same certificate, wrong pin: 0 bytes;
- hardened guacd, wrong pin, ignore=true: 0 bytes.

Not covered: an authenticated desktop session, known-host behaviour, and a redirect or reconnect to a changed certificate. The patched source checks the pin before the cached-certificate fast path, but this test does not exercise that path.
