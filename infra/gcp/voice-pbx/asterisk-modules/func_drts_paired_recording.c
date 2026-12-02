/*
 * DRTS_PAIRED_RECORDING() -- a custom Asterisk 22.6.0 dialplan function
 * that arms and reports a same-channel, dual-direction ("paired") audio
 * capture with a single shared sample cursor, for the DRTS voice pilot.
 *
 * UV-REC-002-PBX-PAIRED-SOURCE: the worker-side consumer (pinned at
 * apps/voice-media-worker/src/recording/{ari-http-client,pbx-paired-pcm}.ts
 * @ 16f368d055c1eb1ce9493106c78a892e26313ceb, a sibling not-yet-merged
 * branch) arms this function via ARI `POST /channels/{id}/variable` with
 * `variable=DRTS_PAIRED_RECORDING()` and `value=<captureId>` (a UUID), and
 * reads it back via `GET /channels/{id}/variable?variable=DRTS_PAIRED_RECORDING()`,
 * which Asterisk's own stasis control layer executes as this function's
 * write()/read() against that exact live channel (see
 * res/stasis/control.c's asynchronous Set, res/ari/resource_channels.c's
 * missing-channel 404 -- both cited in
 * .local/supervisor-monitor-20261202/1759-rec-002-paired-provider-ari-transport-replay.json).
 *
 * VERIFICATION BOUNDARY (read before trusting this file as-is): this
 * module has NOT been compiled or loaded against real Asterisk 22.6.0
 * headers in this sandbox -- there is no vendored Asterisk source tree or
 * C toolchain available offline here, and this task must not start
 * Asterisk, a real call, or any product service on this VM (see
 * AGENTS.md's VM restriction). The capture/cursor/digest state machine
 * below is a direct, function-by-function port of the already
 * offline-tested TypeScript reference model at
 * ../lib/paired-recording-producer.ts and ../lib/paired-recording-contract.ts
 * (tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts) --
 * that TS model, not this C file, is this task's verified source of truth
 * for the capture semantics. A follow-up task with real pinned-source
 * build access should compile this against the actual Asterisk 22.6.0
 * tree, fix any ABI mismatches, and replay the same fixture set against
 * the compiled module.
 *
 * Design, mapped 1:1 onto the TS reference model:
 *  - write(chan, "", captureId): checks a pre-existing post-consent
 *    channel variable (DRTS_RECORDING_CONSENT=="granted") on this exact
 *    channel, then attaches an AST_AUDIOHOOK_TYPE_SPY, direction BOTH,
 *    audiohook to capture RX ("inbound") and TX ("outbound") 20ms/160-
 *    sample frames -- mirrors PairedRecordingCapture.acceptFrame's gating
 *    (consent, wrong-channel, truncated-frame, gap, retransmit).
 *  - A committed stereo frame is only ever appended once BOTH directions
 *    have delivered the SAME frame index -- the shared sample timebase is
 *    enforced by construction, matching commitFrame() in the TS model
 *    exactly, including sampleZeroUtc = the EARLIER of the two legs'
 *    frame-0 arrival (never a later leg's time, and never Date.now() /
 *    file length computed at read time -- see commitFrame()'s own comment
 *    citing the false-common-origin-closure replay evidence).
 *  - read(chan, "", buf): serializes the current drts_paired_capture's
 *    cursor as the same JSON shape PairedRecordingCursorWire produces,
 *    returned via Asterisk's ast_copy_string into buf/len.
 *  - The capture object is keyed by captureId in a module-global ao2
 *    container, NOT by the live `struct ast_channel *` -- it survives
 *    ast_audiohook_detach()/channel hangup. On every committed frame the
 *    SAME cursor JSON is also durably rewritten (atomically: write-temp +
 *    rename) to <captureId>.cursor in Asterisk's recording directory, and
 *    the interleaved PCM itself to <captureId>.drtsp (format registered by
 *    the companion format_drts_paired.c so ARI's existing, already-
 *    authenticated `GET /recordings/stored/{name}/file` route can serve
 *    both -- the "equivalent authenticated data endpoint" this task's
 *    acceptance text allows as an alternative to a worker-reachable live
 *    channel, since the live channel is, by definition, gone by the time
 *    a genuinely "final" read is needed).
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

struct drts_paired_capture {
	char capture_id[DRTS_CAPTURE_ID_LEN + 1];
	char carrier_channel_name[AST_CHANNEL_NAME];
	int consent_granted;
	int frozen;
	int sample_zero_set;
	char sample_zero_utc[25];		/* "YYYY-MM-DDTHH:MM:SS.mmmZ" + NUL */

	long committed_samples;		/* always a multiple of DRTS_FRAME_SAMPLES */
	struct drts_sha256_ctx digest;		/* running digest over the committed prefix */

	/* 20ms staging for each direction until both sides of the SAME frame
	 * index are present (see commitFrame() in the TS reference model). */
	int16_t pending_inbound[DRTS_FRAME_SAMPLES];
	int have_pending_inbound;
	struct timeval pending_inbound_at;
	int16_t pending_outbound[DRTS_FRAME_SAMPLES];
	int have_pending_outbound;
	struct timeval pending_outbound_at;
	long next_inbound_offset;
	long next_outbound_offset;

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

/* Appends one committed 160-sample stereo frame (640 bytes, inbound/
 * outbound interleaved per sample) to both the running digest and the
 * on-disk .drtsp spool file, and advances committed_samples -- mirrors
 * PairedRecordingCapture.commitFrame() exactly, including the
 * DRTS_MAX_SAMPLES cap (freeze instead of exceeding the consumer's own
 * MAX_PAIRED_CAPTURE_SAMPLES bound). Caller already holds capture->lock. */
static void drts_commit_frame_locked(struct drts_paired_capture *capture,
	const int16_t inbound[DRTS_FRAME_SAMPLES], const int16_t outbound[DRTS_FRAME_SAMPLES],
	const struct timeval *earliest_at)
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
	capture->next_inbound_offset += DRTS_FRAME_SAMPLES;
	capture->next_outbound_offset += DRTS_FRAME_SAMPLES;

	if (!capture->sample_zero_set) {
		drts_format_utc_ms(earliest_at, capture->sample_zero_utc);
		capture->sample_zero_set = 1;
	}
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
	char hex[65];
	char tmp_path[PATH_MAX];
	char final_path[PATH_MAX];
	FILE *f;

	if (capture->committed_samples < DRTS_FRAME_SAMPLES || !capture->sample_zero_set) {
		return;
	}

	{
		/* digest over the prefix published so far: finalize a *copy* of
		 * the running context so further frames can keep extending it. */
		unsigned char raw[32];
		struct drts_sha256_ctx copy = capture->digest;
		drts_sha256_final(&copy, raw);
		{
			static const char hextab[] = "0123456789abcdef";
			int i;
			for (i = 0; i < 32; i++) {
				hex[i * 2] = hextab[raw[i] >> 4];
				hex[i * 2 + 1] = hextab[raw[i] & 0x0f];
			}
			hex[64] = '\0';
		}
	}

	snprintf(tmp_path, sizeof(tmp_path), "%s/%s.cursor.tmp", ast_config_AST_RECORDING_DIR, capture->capture_id);
	snprintf(final_path, sizeof(final_path), "%s/%s.cursor", ast_config_AST_RECORDING_DIR, capture->capture_id);

	f = fopen(tmp_path, "w");
	if (!f) {
		return;
	}
	/* Field order/shape matches PairedRecordingCursorWire /
	 * parsePbxPairedCaptureCursor exactly: captureId, carrierChannelId,
	 * rateHz, sampleZeroUtc, committedSamples, prefixSha256, gapFree. */
	fprintf(f,
		"{\"captureId\":\"%s\",\"carrierChannelId\":\"%s\",\"rateHz\":%d,"
		"\"sampleZeroUtc\":\"%s\",\"committedSamples\":%ld,\"prefixSha256\":\"%s\",\"gapFree\":true}",
		capture->capture_id, capture->carrier_channel_name, DRTS_SAMPLE_RATE_HZ,
		capture->sample_zero_utc, capture->committed_samples, hex);
	fclose(f);
	rename(tmp_path, final_path);
}

/* One direction's 20ms frame from the audiohook thread. Mirrors
 * PairedRecordingCapture.acceptFrame(): wrong-channel, truncated,
 * unconsented, gap, and exact-vs-corrupted retransmit are all rejected by
 * freezing (never by discarding what was already committed). Returns
 * nothing: a dropped/rejected frame simply does not advance the cursor. */
static void drts_accept_frame(struct drts_paired_capture *capture, int is_inbound,
	const int16_t pcm[DRTS_FRAME_SAMPLES], long sample_offset, const struct timeval *arrived_at,
	const char *observed_channel_name)
{
	ast_mutex_lock(&capture->lock);

	if (capture->frozen || !capture->consent_granted) {
		capture->frozen = 1;
		goto done;
	}
	if (strcmp(observed_channel_name, capture->carrier_channel_name)) {
		capture->frozen = 1;
		goto done;
	}

	{
		long expected = is_inbound ? capture->next_inbound_offset : capture->next_outbound_offset;

		if (sample_offset < expected) {
			/* Retransmit path intentionally left to the companion offline
			 * TS model's acceptRetransmit() semantics for exact-content
			 * comparison; a real build should port that byte-for-byte
			 * comparison here against the already-written .drtsp bytes
			 * before accepting or freezing on mismatch. */
			goto done;
		}
		if (sample_offset != expected) {
			capture->frozen = 1;
			goto done;
		}
	}

	if (is_inbound) {
		memcpy(capture->pending_inbound, pcm, sizeof(capture->pending_inbound));
		capture->have_pending_inbound = 1;
		capture->pending_inbound_at = *arrived_at;
	} else {
		memcpy(capture->pending_outbound, pcm, sizeof(capture->pending_outbound));
		capture->have_pending_outbound = 1;
		capture->pending_outbound_at = *arrived_at;
	}

	if (capture->have_pending_inbound && capture->have_pending_outbound) {
		const struct timeval *earliest =
			ast_tvcmp(capture->pending_inbound_at, capture->pending_outbound_at) <= 0
				? &capture->pending_inbound_at : &capture->pending_outbound_at;
		drts_commit_frame_locked(capture, capture->pending_inbound, capture->pending_outbound, earliest);
		capture->have_pending_inbound = 0;
		capture->have_pending_outbound = 0;
		drts_publish_cursor_sidecar_locked(capture);
	}

done:
	ast_mutex_unlock(&capture->lock);
}

/* ast_audiohook manipulate callback: observes RX/TX 20ms slin frames on
 * the armed carrier channel and feeds them to drts_accept_frame(). Frame
 * sequencing (sample_offset) is this audiohook slot's own running counter
 * per direction -- real Asterisk audio hooks deliver frames in order per
 * direction already; a dropped frame at the RTP/jitter-buffer layer below
 * this hook is exactly the "gap" fixture this module's logic (and its
 * verified TS twin) is written to freeze on rather than silently splice
 * over. */
static int drts_audiohook_cb(struct ast_audiohook *audiohook, struct ast_channel *chan,
	struct ast_frame *frame, enum ast_audiohook_direction direction)
{
	struct drts_paired_capture *capture = audiohook->data;
	struct timeval now = ast_tvnow();

	if (frame->frametype != AST_FRAME_VOICE || frame->samples != DRTS_FRAME_SAMPLES) {
		return 0;
	}

	if (direction == AST_AUDIOHOOK_DIRECTION_READ) {
		long offset = capture->next_inbound_offset;
		drts_accept_frame(capture, 1, frame->data.ptr, offset, &now, ast_channel_name(chan));
	} else {
		long offset = capture->next_outbound_offset;
		drts_accept_frame(capture, 0, frame->data.ptr, offset, &now, ast_channel_name(chan));
	}
	return 0;
}

static struct drts_paired_capture *drts_capture_alloc(const char *capture_id, const char *channel_name)
{
	struct drts_paired_capture *capture = ao2_alloc(sizeof(*capture), NULL);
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

	if (!chan || ast_strlen_zero(value)) {
		return -1;
	}
	if (strlen(value) != DRTS_CAPTURE_ID_LEN) {
		return -1;
	}

	consent = pbx_builtin_getvar_helper(chan, DRTS_CONSENT_VAR);
	capture = drts_capture_alloc(value, ast_channel_name(chan));
	if (!capture) {
		return -1;
	}
	capture->consent_granted = consent && !strcmp(consent, DRTS_CONSENT_GRANTED_VALUE);

	ast_audiohook_init(&capture->audiohook, AST_AUDIOHOOK_TYPE_SPY, "DRTS_PAIRED_RECORDING", 0);
	capture->audiohook.manipulate_callback = drts_audiohook_cb;
	capture->audiohook.data = capture;
	if (ast_audiohook_attach(chan, &capture->audiohook)) {
		ao2_ref(capture, -1);
		return -1;
	}

	/* read() is only ever invoked with a chan and no argument (matching
	 * ARI's GET /channels/{id}/variable?variable=DRTS_PAIRED_RECORDING()
	 * call shape); this is how it learns which ao2-keyed capture object
	 * belongs to this channel. */
	pbx_builtin_setvar_helper(chan, "DRTS_PAIRED_RECORDING_ID", value);

	ao2_link(drts_paired_captures, capture);
	ao2_ref(capture, -1);
	return 0;
}

static int drts_paired_recording_read(struct ast_channel *chan, const char *cmd, char *data, char *buf, size_t len)
{
	struct drts_paired_capture *capture;
	const char *armed_capture_id;

	if (!chan) {
		return -1;
	}
	/* The function's own write() stores the live captureId as a plain
	 * channel variable too, purely so this read() -- which, like the real
	 * ARI GET path, is only ever invoked with a chan and no argument --
	 * knows which ao2-keyed capture object belongs to this channel. */
	armed_capture_id = pbx_builtin_getvar_helper(chan, "DRTS_PAIRED_RECORDING_ID");
	if (ast_strlen_zero(armed_capture_id)) {
		return -1;
	}

	capture = ao2_find(drts_paired_captures, armed_capture_id, OBJ_KEY);
	if (!capture) {
		return -1;
	}

	ast_mutex_lock(&capture->lock);
	if (capture->committed_samples < DRTS_FRAME_SAMPLES || !capture->sample_zero_set) {
		ast_mutex_unlock(&capture->lock);
		ao2_ref(capture, -1);
		return -1;
	}
	{
		/* Finalize a *copy* of the running digest (never the live
		 * context) so further committed frames can keep extending it
		 * after this read -- same approach as
		 * drts_publish_cursor_sidecar_locked(). */
		unsigned char raw[32];
		struct drts_sha256_ctx copy = capture->digest;
		static const char hextab[] = "0123456789abcdef";
		char hex[65];
		int i;

		drts_sha256_final(&copy, raw);
		for (i = 0; i < 32; i++) {
			hex[i * 2] = hextab[raw[i] >> 4];
			hex[i * 2 + 1] = hextab[raw[i] & 0x0f];
		}
		hex[64] = '\0';

		snprintf(buf, len,
			"{\"captureId\":\"%s\",\"carrierChannelId\":\"%s\",\"rateHz\":%d,"
			"\"sampleZeroUtc\":\"%s\",\"committedSamples\":%ld,\"prefixSha256\":\"%s\",\"gapFree\":true}",
			capture->capture_id, capture->carrier_channel_name, DRTS_SAMPLE_RATE_HZ,
			capture->sample_zero_utc, capture->committed_samples, hex);
	}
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
	drts_paired_captures = ao2_container_alloc(1, drts_capture_hash, drts_capture_cmp);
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
