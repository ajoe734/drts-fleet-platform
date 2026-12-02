#ifndef DRTS_SHA256_H
#define DRTS_SHA256_H

/*
 * Minimal, self-contained SHA-256 (public domain, based on the reference
 * FIPS 180-4 algorithm). Vendored instead of depending on an Asterisk
 * internal symbol: Asterisk core does not guarantee a public SHA-256
 * helper across build configurations (only MD5/SHA-1 helpers are reliably
 * present via asterisk/utils.h), and this module must not take on an
 * OpenSSL linkage dependency beyond what the pinned Asterisk package
 * already carries.
 */

#include <stdint.h>
#include <stddef.h>

struct drts_sha256_ctx {
	uint32_t state[8];
	uint64_t bitlen;
	unsigned char buffer[64];
	size_t buffer_len;
};

void drts_sha256_init(struct drts_sha256_ctx *ctx);
void drts_sha256_update(struct drts_sha256_ctx *ctx, const unsigned char *data, size_t len);
/* Writes the 32 raw digest bytes to out32. Does not mutate ctx further. */
void drts_sha256_final(struct drts_sha256_ctx *ctx, unsigned char out32[32]);
/* Convenience: lowercase hex digest, 65 bytes (64 hex chars + NUL). */
void drts_sha256_hex(const unsigned char *data, size_t len, char out_hex65[65]);

#endif /* DRTS_SHA256_H */
