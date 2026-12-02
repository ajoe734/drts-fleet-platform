# Asterisk paired recording

The pilot bridge places the carrier and its ExternalMedia peer on a shared
8 kHz clock. The recording module accepts a window after the exact G.711
carrier payload reaches the RTP send boundary. The writer checks continuity,
writes both directions as interleaved PCM and exposes a digest for the
committed prefix.

The authenticated voice worker sets a carrier-local
`DRTS_RECORDING_CONSENT` marker containing the capture UUID after it verifies
recording consent. It then requests that same UUID through
`DRTS_PAIRED_RECORDING()`. The module consumes the marker once and binds the
capture to the current dedicated bridge, carrier and media peer.

The live ARI variable reports the prefix in `<capture-id>.raw`. The module
checks Asterisk's terminal channel flags when the carrier leaves the bridge
and again at `StasisEnd`. With those checks and a continuous capture, it
closes the PCM and publishes `<capture-id>-final.raw` via an atomic link.
A live bridge or application move ends the capture without a terminal cursor.
The terminal cursor contains the last verified sample and the timestamp of
that Stasis event. The worker reads both files through the authenticated ARI
stored-recording endpoint using their stems.

## Build the pilot source

Prepare the disposable Asterisk 22.6.0 tree before compiling Asterisk and its
modules. The preparation target verifies the stock files, applies the pilot
patch and records the resulting fingerprints.

```sh
make -C infra/gcp/voice-pbx/asterisk-modules ASTERISK_SRC="$asterisk_source" prepare-paired-source
```

Configure and build Asterisk in that tree. Use its generated headers for the
custom module build.

```sh
make -C infra/gcp/voice-pbx/asterisk-modules ASTERISK_SRC="$asterisk_source"
```
