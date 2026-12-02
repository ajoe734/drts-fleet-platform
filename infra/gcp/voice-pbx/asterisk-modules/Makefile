# DRTS paired-recording Asterisk modules -- reproducible build description.
#
# Not executed by this task or by any bounded repo check: there is no
# vendored Asterisk 22.6.0 source tree, Asterisk development headers, or C
# toolchain available in this sandbox, and this task must not start
# Asterisk, a real call, or any product/Docker service on this VM (see
# AGENTS.md). This Makefile documents the exact, pinned build a future
# round with real build access should run and verify, against the same
# pinned release this pilot's asterisk-build-manifest.yaml.template already
# declares (ASTERISK_PINNED_VERSION / ASTERISK_PINNED_PACKAGE in
# ../lib/constants.ts).
#
# ASTERISK_SRC must point at an extracted, pinned
# asterisk-22.6.0-GCP-pilot.tar.gz (the exact artifact
# asterisk-build-manifest.yaml.template names) -- never an unpinned
# "latest" checkout.

ASTERISK_SRC ?= /usr/src/asterisk-22.6.0-GCP-pilot
ASTERISK_MODDIR ?= /usr/lib/asterisk/modules
CC ?= gcc
CFLAGS = -Wall -Wextra -fPIC -DAST_MODULE_SELF_SYM=__internal_self \
         -I$(ASTERISK_SRC)/include

.PHONY: all install clean verify-pinned-source

all: func_drts_paired_recording.so format_drts_paired.so

# Fails closed rather than silently building against whatever source tree
# happens to be at ASTERISK_SRC if it isn't actually the pinned release.
verify-pinned-source:
	@test -f "$(ASTERISK_SRC)/include/asterisk/version.h" || \
		(echo "ASTERISK_SRC does not look like an extracted Asterisk source tree: $(ASTERISK_SRC)" >&2; exit 1)
	@grep -q '22\.6\.0' "$(ASTERISK_SRC)/include/asterisk/version.h" || \
		(echo "ASTERISK_SRC is not the pinned 22.6.0 release (see lib/constants.ts ASTERISK_PINNED_VERSION)" >&2; exit 1)

sha256.o: sha256.c sha256.h
	$(CC) $(CFLAGS) -c -o $@ sha256.c

func_drts_paired_recording.so: verify-pinned-source func_drts_paired_recording.c sha256.o sha256.h
	$(CC) $(CFLAGS) -shared -o $@ func_drts_paired_recording.c sha256.o

format_drts_paired.so: verify-pinned-source format_drts_paired.c
	$(CC) $(CFLAGS) -shared -o $@ format_drts_paired.c

install: all
	install -m 0755 func_drts_paired_recording.so "$(ASTERISK_MODDIR)/"
	install -m 0755 format_drts_paired.so "$(ASTERISK_MODDIR)/"

clean:
	rm -f -- *.o *.so
