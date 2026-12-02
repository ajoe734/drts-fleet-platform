/*
 * DRTS_PAIRED_RECORDING() -- a custom Asterisk 22.6.0 dialplan function
 * that arms and reports a same-channel, dual-direction ("paired") audio
 * capture with a single shared sample cursor, for the DRTS voice pilot.
 *
 * UV-REC-002-PBX-PAIRED-SOURCE: the worker-side consumer
 * (apps/voice-media-worker/src/pbx/ari-http-client.ts's armPairedRecording/
 * readPairedRecording, on a sibling not-yet-merged branch) arms this
 * function via ARI `POST /channels/{id}/variable` with
 * `variable=DRTS_PAIRED_RECORDING()` and `value=<captureId>` (a UUID), and
 * reads it back via `GET /channels/{id}/variable?variable=DRTS_PAIRED_RECORDING()`.
 *
 * VERIFICATION BOUNDARY: this file has been syntax-checked (gcc -fsyntax-
 * only, zero errors/warnings from this module's own code) against the
 * actual pinned Asterisk 22.6.0 headers using this task's own offline
 * native-validation harness
 * (.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation/
 * syntax-check-module), and the vendored sha256.{c,h} digest
 * implementation has been independently verified (17 one-shot vectors +
 * 848 incremental frame-prefix checks against Python hashlib, see
 * .local/supervisor-monitor-20261202/1819-rec-002-native-digest-fixture.json).
 * It is NOT linked into a shared object or loaded into a running Asterisk
 * process (this VM must not start Asterisk or a real call; see
 * AGENTS.md). The capture/cursor/digest gating semantics (consent,
 * truncation, the shared-timebase stereo commit, the DRTS_MAX_SAMPLES cap,
 * the sidecar final-readback design) are a direct, function-by-function
 * port of the already offline-tested TypeScript reference model at
 * ../lib/paired-recording-producer.ts / ../lib/paired-recording-contract.ts
 * (tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts) --
 * that TS model remains this task's verified source of truth. Two of the
 * TS model's rejection paths do not have a real analogue at this exact
 * layer and are intentionally NOT ported here (see the comments at
 * drts_capture_thread() and drts_paired_recording_write() below for why):
 * "wrong leg" (an ast_audiohook is attached to one specific channel for
 * its whole life -- there is no way for it to ever observe a frame
 * "belonging" to a different channel) and byte-exact retransmit comparison
 * (an audiohook's slinfactory already delivers each direction strictly in
 * order; a retransmitted/duplicate frame is a worker-HTTP-transport
 * concern, not something this audiohook ever sees).
 *
 * Design:
 *  - write(chan, "", captureId): checks a pre-existing post-consent
 *    channel variable (DRTS_RECORDING_CONSENT=="granted") on this exact
 *    channel; refuses to arm at all without it (stricter than, but
 *    consistent with, the TS model's "freeze on first frame" -- there is
 *    no reason to attach an audiohook and spawn a thread for a capture
 *    that can never commit anything).
 *  - Attaches an AST_AUDIOHOOK_TYPE_SPY (direction BOTH, TRIGGER_SYNC)
 *    audiohook, then -- following the exact pull model
 *    apps/app_mixmonitor.c's own recording thread uses, including its
 *    MUXFLAG_INTERLEAVED ('D' option) stereo-interleave layout
 *    (read_buf/write_buf -> stereo_buf[i*2]/stereo_buf[i*2+1]), the
 *    closest real precedent in the pinned Asterisk source for this
 *    module's own inbound/outbound interleaving -- spawns a dedicated
 *    thread that calls ast_audiohook_read_frame_all() in a loop. A window
 *    with EITHER direction missing (a genuine RTP/jitter-buffer gap below
 *    this hook, not just late scheduling) freezes the capture at the last
 *    committed boundary, exactly like the TS model's gap handling: nothing
 *    already committed is ever discarded.
 *  - sampleZeroUtc is the wall-clock moment the FIRST fully-paired window
 *    was read back from the audiohook -- never Date.now() at read time,
 *    and never inferred from either side's file length (the false-common-
 *    origin-closure bug this task replaces -- see
 *    .local/supervisor-monitor-20261202/1755-rec-002-false-common-origin-closure-replay.json).
 *  - read(chan, "", buf): serializes the current drts_paired_capture's
 *    cursor as the same JSON shape PairedRecordingCursorWire produces.
 *  - The capture object is keyed by captureId in a module-global ao2
 *    container, NOT by the live `struct ast_channel *` -- it survives
 *    the audiohook's own detach/channel teardown. On every committed
 *    frame the same cursor JSON is also durably rewritten (atomically:
 *    write-temp + rename) to <captureId>.cursor in Asterisk's recording
 *    directory, and the interleaved PCM itself to <captureId>.drtsp
 *    (format registered by the companion format_drts_paired.c so ARI's
 *    existing, already-authenticated `GET /recordings/stored/{name}/file`
 *    route can serve both) -- the "equivalent authenticated data endpoint"
 *    this task's acceptance text allows as an alternative to a worker-
 *    reachable live channel, since the live channel is, by definition,
 *    gone by the time a genuinely "final" read is needed. See
 *    asterisk-modules/README.md for the worker-side follow-up this still
 *    needs (reading this sidecar instead of retrying the dead channel's
 *    per-channel variable route).
 */

#include "asterisk.h"

#include "asterisk/module.h"
#include "asterisk/pbx.h"
#include "asterisk/channel.h"
#include "asterisk/audiohook.h"
#include "asterisk/astobj2.h"
#include "asterisk/lock.h"
#include "asterisk/app.h"
#include "asterisk/config.h"
#include "asterisk/paths.h"
#include "asterisk/format_cache.h"
#include "asterisk/frame.h"

#include "sha256.h"

#include <stdio.h>
#include <string.h>
#include <time.h>

#define DRTS_FRAME_SAMPLES 160			/* 20ms @ 8kHz, matches PAIRED_RECORDING_FRAME_SAMPLES */
#define DRTS_SAMPLE_RATE_HZ 8000		/* matches PAIRED_RECORDING_SAMPLE_RATE_HZ / ASTERISK_WAV_SAMPLE_RATE */
#define DRTS_MAX_SAMPLES (DRTS_SAMPLE_RATE_HZ * 15 * 60)	/* matches PAIRED_RECORDING_MAX_SAMPLES */
#define DRTS_CAPTURE_ID_LEN 36			/* 8-4-4-4-12 hex UUID, no braces */
#define DRTS_CONSENT_VAR "DRTS_RECORDING_CONSENT"
#define DRTS_CONSENT_GRANTED_VALUE "granted"
#define DRTS_ARMED_ID_VAR "DRTS_PAIRED_RECORDING_ID"

struct drts_paired_capture {
	char capture_id[DRTS_CAPTURE_ID_LEN + 1];
	char carrier_channel_name[AST_CHANNEL_NAME];
	int frozen;
	int sample_zero_set;
	char sample_zero_utc[25];		/* "YYYY-MM-DDTHH:MM:SS.mmmZ" + NUL */

	long committed_samples;		/* always a multiple of DRTS_FRAME_SAMPLES */
	struct drts_sha256_ctx digest;		/* running digest over the committed prefix */

	FILE *pcm_file;			/* <AST_RECORDING_DIR>/<captureId>.drtsp, append-only */
	struct ast_audiohook audiohook;
	ast_mutex_t lock;
};

/* Keyed by capture_id; outlives ast_audiohook_detach()/channel teardown on
 * purpose (see this file's header comment on the final-readback design). */
static struct ao2_container *drts_paired_captures;

static int drts_capture_hash(const void *obj, const int flags)
{
	const struct drts_paired_capture *capture = obj;
	const char *key = (flags & OBJ_KEY) ? obj : capture->capture_id;
	return ast_str_hash(key);
}

static int drts_capture_cmp(void *obj, void *arg, int flags)
{
	struct drts_paired_capture *capture = obj;
	const char *key = (flags & OBJ_KEY) ? arg : ((struct drts_paired_capture *) arg)->capture_id;
	return !strcmp(capture->capture_id, key) ? (CMP_MATCH | CMP_STOP) : 0;
}

static void drts_capture_destructor(void *obj)
{
	struct drts_paired_capture *capture = obj;

	if (capture->pcm_file) {
		fclose(capture->pcm_file);
	}
	ast_audiohook_destroy(&capture->audiohook);
	ast_mutex_destroy(&capture->lock);
}

static void drts_format_utc_ms(const struct timeval *tv, char out[25])
{
	struct tm tm_utc;
	time_t seconds = tv->tv_sec;
	int ms = (int) (tv->tv_usec / 1000);

	gmtime_r(&seconds, &tm_utc);
	/* Matches new Date(ms).toISOString() exactly: millisecond precision,
	 * trailing "Z", zero-padded -- the same round-trip shape
	 * parsePairedRecordingCursorWire()/parsePbxPairedCaptureCursor()
	 * requires (24 characters, Date.parse(x) === x after reformat). */
	snprintf(out, 25, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
		tm_utc.tm_year + 1900, tm_utc.tm_mon + 1, tm_utc.tm_mday,
		tm_utc.tm_hour, tm_utc.tm_min, tm_utc.tm_sec, ms);
}

static void drts_digest_hex_locked(struct drts_paired_capture *capture, char hex[65])
{
	/* Finalize a *copy* of the running digest (never the live context) so
	 * further committed frames can keep extending it afterward. */
	unsigned char raw[32];
	struct drts_sha256_ctx copy = capture->digest;
	static const char hextab[] = "0123456789abcdef";
	int i;

	drts_sha256_final(&copy, raw);
	for (i = 0; i < 32; i++) {
		hex[i * 2] = hextab[raw[i] >> 4];
		hex[i * 2 + 1] = hextab[raw[i] & 0x0f];
	}
	hex[64] = '\0';
}

static void drts_format_cursor_json_locked(struct drts_paired_capture *capture, char *buf, size_t len)
{
	char hex[65];

	drts_digest_hex_locked(capture, hex);
	/* Field order/shape matches PairedRecordingCursorWire /
	 * parsePbxPairedCaptureCursor exactly: captureId, carrierChannelId,
	 * rateHz, sampleZeroUtc, committedSamples, prefixSha256, gapFree. */
	snprintf(buf, len,
		"{\"captureId\":\"%s\",\"carrierChannelId\":\"%s\",\"rateHz\":%d,"
		"\"sampleZeroUtc\":\"%s\",\"committedSamples\":%ld,\"prefixSha256\":\"%s\",\"gapFree\":true}",
		capture->capture_id, capture->carrier_channel_name, DRTS_SAMPLE_RATE_HZ,
		capture->sample_zero_utc, capture->committed_samples, hex);
}

/* Writes the current cursor JSON to <recordingDir>/<captureId>.cursor,
 * atomically (temp file + rename), so it stays durably readable via the
 * stored-recordings file route after this capture object and its carrier
 * channel are both gone -- the task's "final readback, independent of
 * carrier lifecycle" requirement. No-op while nothing gap-free has been
 * committed yet (mirrors cursor() returning null in the TS model). Caller
 * already holds capture->lock. */
static void drts_publish_cursor_sidecar_locked(struct drts_paired_capture *capture)
{
	char json[1024];
	char tmp_path[PATH_MAX];
	char final_path[PATH_MAX];
	FILE *f;

	if (capture->committed_samples < DRTS_FRAME_SAMPLES || !capture->sample_zero_set) {
		return;
	}

	drts_format_cursor_json_locked(capture, json, sizeof(json));
	snprintf(tmp_path, sizeof(tmp_path), "%s/%s.cursor.tmp", ast_config_AST_RECORDING_DIR, capture->capture_id);
	snprintf(final_path, sizeof(final_path), "%s/%s.cursor", ast_config_AST_RECORDING_DIR, capture->capture_id);

	f = fopen(tmp_path, "w");
	if (!f) {
		return;
	}
	fputs(json, f);
	fclose(f);
	rename(tmp_path, final_path);
}

/* Commits one fully-paired 160-sample stereo window (640 bytes, inbound/
 * outbound interleaved per sample, matching app_mixmonitor.c's own
 * MUXFLAG_INTERLEAVED stereo_buf[i*2]/[i*2+1] layout) to both the running
 * digest and the on-disk .drtsp spool file, and advances committed_samples
 * -- mirrors PairedRecordingCapture.commitFrame() in the TS reference
 * model, including the DRTS_MAX_SAMPLES cap (freeze instead of exceeding
 * the consumer's own MAX_PAIRED_CAPTURE_SAMPLES bound). Caller already
 * holds capture->lock. */
static void drts_commit_window_locked(struct drts_paired_capture *capture,
	const int16_t inbound[DRTS_FRAME_SAMPLES], const int16_t outbound[DRTS_FRAME_SAMPLES],
	const struct timeval *read_at)
{
	unsigned char interleaved[DRTS_FRAME_SAMPLES * 4];
	int i;

	if (capture->committed_samples + DRTS_FRAME_SAMPLES > DRTS_MAX_SAMPLES) {
		capture->frozen = 1;
		return;
	}

	for (i = 0; i < DRTS_FRAME_SAMPLES; i++) {
		interleaved[i * 4] = (unsigned char) (inbound[i] & 0xff);
		interleaved[i * 4 + 1] = (unsigned char) ((inbound[i] >> 8) & 0xff);
		interleaved[i * 4 + 2] = (unsigned char) (outbound[i] & 0xff);
		interleaved[i * 4 + 3] = (unsigned char) ((outbound[i] >> 8) & 0xff);
	}

	if (capture->pcm_file) {
		fwrite(interleaved, 1, sizeof(interleaved), capture->pcm_file);
		fflush(capture->pcm_file);
	}
	drts_sha256_update(&capture->digest, interleaved, sizeof(interleaved));
	capture->committed_samples += DRTS_FRAME_SAMPLES;

	if (!capture->sample_zero_set) {
		drts_format_utc_ms(read_at, capture->sample_zero_utc);
		capture->sample_zero_set = 1;
	}
	drts_publish_cursor_sidecar_locked(capture);
}

/*
 * Dedicated capture thread, one per armed capture -- the same pull model
 * apps/app_mixmonitor.c's own mixmonitor_thread() uses for a SPY-type
 * audiohook (a manipulate_callback, by contrast, is only ever invoked for
 * AST_AUDIOHOOK_TYPE_MANIPULATE hooks; main/audiohook.c's
 * audiohook_list_internal() never calls it for a SPY hook's spy_list).
 *
 * "Wrong leg" has no analogue here: this audiohook is attached to exactly
 * one channel (the one passed to write()) for its entire life, so every
 * window this loop ever reads genuinely came from that same carrier
 * channel. ast_audiohook_read_frame_all() already returns the two
 * directions read from the SAME synchronized window (TRIGGER_SYNC keeps
 * the read/write slinfactories from drifting apart); a window where only
 * one side actually produced samples is a real gap below this hook, not a
 * pairing mistake this code could make -- freezing on it is the "gap"
 * fixture's real-system analogue.
 */
static void *drts_capture_thread(void *obj)
{
	struct drts_paired_capture *capture = obj;
	struct ast_format *format_slin = ast_format_cache_get_slin_by_rate(DRTS_SAMPLE_RATE_HZ);

	ast_audiohook_lock(&capture->audiohook);
	while (capture->audiohook.status == AST_AUDIOHOOK_STATUS_RUNNING) {
		struct ast_frame *fr_read = NULL;
		struct ast_frame *fr_write = NULL;
		struct ast_frame *fr = ast_audiohook_read_frame_all(&capture->audiohook, DRTS_FRAME_SAMPLES,
			format_slin, &fr_read, &fr_write);

		if (!fr) {
			ast_audiohook_trigger_wait(&capture->audiohook);
			if (capture->audiohook.status != AST_AUDIOHOOK_STATUS_RUNNING) {
				break;
			}
			continue;
		}

		ast_audiohook_unlock(&capture->audiohook);

		ast_mutex_lock(&capture->lock);
		if (!capture->frozen) {
			if (!fr_read || !fr_write
				|| fr_read->samples != DRTS_FRAME_SAMPLES || fr_write->samples != DRTS_FRAME_SAMPLES) {
				/* One side produced nothing for this window: a genuine
				 * gap below this hook. Freeze at the last committed
				 * boundary; everything committed so far stays valid. */
				capture->frozen = 1;
			} else {
				struct timeval read_at = ast_tvnow();
				drts_commit_window_locked(capture, fr_read->data.ptr, fr_write->data.ptr, &read_at);
			}
		}
		ast_mutex_unlock(&capture->lock);

		ast_frame_free(fr, 0);
		if (fr_read) {
			ast_frame_free(fr_read, 0);
		}
		if (fr_write) {
			ast_frame_free(fr_write, 0);
		}

		ast_audiohook_lock(&capture->audiohook);
	}
	ast_audiohook_unlock(&capture->audiohook);

	ao2_ref(capture, -1);
	return NULL;
}

static struct drts_paired_capture *drts_capture_alloc(const char *capture_id, const char *channel_name)
{
	struct drts_paired_capture *capture = ao2_alloc(sizeof(*capture), drts_capture_destructor);
	char pcm_path[PATH_MAX];

	if (!capture) {
		return NULL;
	}
	ast_copy_string(capture->capture_id, capture_id, sizeof(capture->capture_id));
	ast_copy_string(capture->carrier_channel_name, channel_name, sizeof(capture->carrier_channel_name));
	ast_mutex_init(&capture->lock);
	drts_sha256_init(&capture->digest);

	snprintf(pcm_path, sizeof(pcm_path), "%s/%s.drtsp", ast_config_AST_RECORDING_DIR, capture_id);
	capture->pcm_file = fopen(pcm_path, "wb");

	return capture;
}

static int drts_paired_recording_write(struct ast_channel *chan, const char *cmd, char *data, const char *value)
{
	const char *consent;
	struct drts_paired_capture *capture;
	pthread_t thread;

	(void) cmd;
	(void) data;

	if (!chan || ast_strlen_zero(value) || strlen(value) != DRTS_CAPTURE_ID_LEN) {
		return -1;
	}

	/* Consent is checked once, here, before anything is armed -- there is
	 * no point attaching an audiohook and spawning a capture thread for a
	 * capture that is never allowed to commit a single sample. This is
	 * stricter than, but consistent with, the TS reference model's
	 * "accept the arm request but freeze on the very first frame"
	 * behaviour: both ways, zero audio is ever committed without consent. */
	consent = pbx_builtin_getvar_helper(chan, DRTS_CONSENT_VAR);
	if (!consent || strcmp(consent, DRTS_CONSENT_GRANTED_VALUE)) {
		return -1;
	}

	capture = drts_capture_alloc(value, ast_channel_name(chan));
	if (!capture) {
		return -1;
	}

	if (ast_audiohook_init(&capture->audiohook, AST_AUDIOHOOK_TYPE_SPY, "DRTS_PAIRED_RECORDING", 0)) {
		ao2_ref(capture, -1);
		return -1;
	}
	ast_set_flag(&capture->audiohook, AST_AUDIOHOOK_TRIGGER_SYNC);
	if (ast_audiohook_attach(chan, &capture->audiohook)) {
		ao2_ref(capture, -1);
		return -1;
	}

	/* One extra reference for the capture thread; it drops it on exit
	 * (drts_capture_thread's own ao2_ref(capture, -1)). */
	ao2_ref(capture, +1);
	if (ast_pthread_create_detached_background(&thread, NULL, drts_capture_thread, capture)) {
		ao2_ref(capture, -1);
		ast_audiohook_lock(&capture->audiohook);
		ast_audiohook_detach(&capture->audiohook);
		ast_audiohook_unlock(&capture->audiohook);
		ao2_ref(capture, -1);
		return -1;
	}

	/* read() is only ever invoked with a chan and no argument (matching
	 * ARI's GET /channels/{id}/variable?variable=DRTS_PAIRED_RECORDING()
	 * call shape); this is how it learns which ao2-keyed capture object
	 * belongs to this channel. */
	pbx_builtin_setvar_helper(chan, DRTS_ARMED_ID_VAR, value);

	ao2_link(drts_paired_captures, capture);
	ao2_ref(capture, -1);
	return 0;
}

static int drts_paired_recording_read(struct ast_channel *chan, const char *cmd, char *data, char *buf, size_t len)
{
	struct drts_paired_capture *capture;
	const char *armed_capture_id;

	(void) cmd;
	(void) data;

	if (!chan) {
		return -1;
	}
	armed_capture_id = pbx_builtin_getvar_helper(chan, DRTS_ARMED_ID_VAR);
	if (ast_strlen_zero(armed_capture_id)) {
		return -1;
	}

	capture = ao2_find(drts_paired_captures, (void *) armed_capture_id, OBJ_SEARCH_KEY);
	if (!capture) {
		return -1;
	}

	ast_mutex_lock(&capture->lock);
	if (capture->committed_samples < DRTS_FRAME_SAMPLES || !capture->sample_zero_set) {
		ast_mutex_unlock(&capture->lock);
		ao2_ref(capture, -1);
		return -1;
	}
	drts_format_cursor_json_locked(capture, buf, len);
	ast_mutex_unlock(&capture->lock);
	ao2_ref(capture, -1);
	return 0;
}

static struct ast_custom_function drts_paired_recording_function = {
	.name = "DRTS_PAIRED_RECORDING",
	.read = drts_paired_recording_read,
	.write = drts_paired_recording_write,
};

static int load_module(void)
{
	drts_paired_captures = ao2_container_alloc_hash(AO2_ALLOC_OPT_LOCK_MUTEX, 0, 53,
		drts_capture_hash, NULL, drts_capture_cmp);
	if (!drts_paired_captures) {
		return AST_MODULE_LOAD_DECLINE;
	}
	return ast_custom_function_register(&drts_paired_recording_function);
}

static int unload_module(void)
{
	ast_custom_function_unregister(&drts_paired_recording_function);
	ao2_ref(drts_paired_captures, -1);
	return 0;
}

AST_MODULE_INFO_STANDARD(ASTERISK_GPL_KEY, "DRTS paired dual-leg recording cursor function");
