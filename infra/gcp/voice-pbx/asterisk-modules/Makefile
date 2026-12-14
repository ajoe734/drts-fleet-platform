# DRTS paired-recording Asterisk modules -- reproducible build description.
#
# Build against the configured 22.12.0 source named in the pilot manifest.
# The all target compiles shared modules for offline verification.
#
# ASTERISK_SRC must point at an extracted, pinned
# official asterisk-22.12.0.tar.gz with the pilot patch applied (the exact artifact
# asterisk-build-manifest.yaml.template names) -- never an unpinned
# "latest" checkout.

ASTERISK_SRC ?= /usr/src/asterisk-22.12.0
.DEFAULT_GOAL := all
ASTERISK_MODDIR ?= /usr/lib/asterisk/modules
CC ?= gcc
CFLAGS = -std=gnu11 -Wall -Wextra -Werror=implicit-function-declaration -fPIC
asterisk_cppflags = -D_GNU_SOURCE -I"$(ASTERISK_SRC)/include"
module_cppflags = -DAST_MODULE='"$(basename $@)"' \
                  -DAST_MODULE_SELF_SYM=__internal_$(basename $@)_self

.PHONY: all install clean verify-pinned-source prepare-paired-source verify-native-objects

# Uses upstream object recipes only; never links/starts the Asterisk daemon.
verify-native-objects: verify-pinned-source
	$(MAKE) -C "$(ASTERISK_SRC)" -f Makefile -f "$(CURDIR)/offline-native-objects.mk" maintained-objects
	@for symbol in ast_drts_carrier_write_swap ast_drts_carrier_write_current ast_drts_carrier_write_matches; do \
		nm -g --defined-only "$(ASTERISK_SRC)/main/channel.o" | awk -v symbol="$$symbol" '$$2 == "T" && $$3 == symbol { found=1 } END { exit !found }' || exit 1; \
	done

all: func_drts_paired_recording.so format_drts_paired.so

# Apply the pilot source patch before building Asterisk itself.
prepare-paired-source:
	sh ./prepare-asterisk-source.sh "$(ASTERISK_SRC)"

# Fails closed rather than silently building against whatever source tree
# happens to be at ASTERISK_SRC if it isn't actually the pinned release.
verify-pinned-source:
	@test -r "$(ASTERISK_SRC)/.version" || \
		(echo "ASTERISK_SRC does not look like an extracted Asterisk source tree: $(ASTERISK_SRC)" >&2; exit 1)
	@test "$$(cat "$(ASTERISK_SRC)/.version")" = "22.12.0" || \
		(echo "ASTERISK_SRC is not the pinned 22.12.0 release (see lib/constants.ts ASTERISK_PINNED_VERSION)" >&2; exit 1)
	@test -r "$(ASTERISK_SRC)/include/asterisk/autoconfig.h" && \
		test -r "$(ASTERISK_SRC)/include/asterisk/buildopts.h" || \
		(echo "Configure the pinned Asterisk source and generate include/asterisk/buildopts.h first." >&2; exit 1)
	@sh ./prepare-asterisk-source.sh "$(ASTERISK_SRC)" verify

sha256.o: sha256.c sha256.h | verify-pinned-source
	$(CC) $(CPPFLAGS) $(asterisk_cppflags) $(CFLAGS) -c -o $@ sha256.c

func_drts_paired_recording.so: func_drts_paired_recording.c paired-capture-timeline.h paired-recording-grant.h sha256.o sha256.h | verify-pinned-source
	$(CC) $(CPPFLAGS) $(asterisk_cppflags) $(module_cppflags) $(CFLAGS) $(LDFLAGS) -shared -o $@ func_drts_paired_recording.c sha256.o $(LDLIBS)

format_drts_paired.so: format_drts_paired.c | verify-pinned-source
	$(CC) $(CPPFLAGS) $(asterisk_cppflags) $(module_cppflags) $(CFLAGS) $(LDFLAGS) -shared -o $@ format_drts_paired.c $(LDLIBS)

install: all
	install -m 0755 func_drts_paired_recording.so "$(ASTERISK_MODDIR)/"
	install -m 0755 format_drts_paired.so "$(ASTERISK_MODDIR)/"

clean:
	rm -f -- *.o *.so
