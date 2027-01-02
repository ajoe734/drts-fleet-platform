/*
 * DRTS paired carrier recording for the pinned Asterisk pilot.
 * Copyright (C) 2026 DRTS
 * Distributed under the GNU General Public License, Version 2.
 */

#include "asterisk.h"

#include "asterisk/astobj2.h"
#include "asterisk/bridge.h"
#include "asterisk/bridge_channel.h"
#include "asterisk/bridge_technology.h"
#include "asterisk/module.h"
#include "asterisk/paths.h"
#include "asterisk/pbx.h"
#include "asterisk/utils.h"
#define AST_API_MODULE
#include "asterisk/drts_paired_recording.h"

#include "paired-capture-timeline.h"
#include "paired-recording-grant.h"
#include "sha256.h"

#include <fcntl.h>
#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define CAPTURE_UUID_LEN 36
#define SLOT_QUEUE_LEN 32
#define CAPTURE_TIMEOUT_SECONDS (16 * 60)

struct drts_scope {
	char bridge[AST_MAX_UNIQUEID];
	char carrier[AST_MAX_UNIQUEID];
	char peer[AST_MAX_UNIQUEID];
};

struct drts_pcm_slot {
	int16_t inbound[DRTS_PAIRED_WINDOW_SAMPLES];
	int16_t outbound[DRTS_PAIRED_WINDOW_SAMPLES];
};

struct drts_capture {
	struct drts_scope scope;
	char capture_id[CAPTURE_UUID_LEN + 1];
	char pcm_path[PATH_MAX];
	ast_mutex_t slot_lock;
	ast_cond_t ready;
	struct drts_capture_timeline timeline;
	struct timeval stasis_end;
	struct drts_pcm_slot slots[SLOT_QUEUE_LEN];
	unsigned int first_pending;
	unsigned int pending;
	atomic_bool failed;
	atomic_bool departed;
	bool ending;
	ast_mutex_t spool_lock;
	FILE *pcm;
	uint64_t committed;
	struct drts_sha256_ctx digest;
	char sample_zero[25];
	bool published;
};

AST_RWLOCK_DEFINE_STATIC(registry_lock);
static struct ao2_container *captures;

static struct ao2_container *registry_ref(void)
{
	struct ao2_container *value;
	ast_rwlock_rdlock(&registry_lock);
	value = ao2_bump(captures);
	ast_rwlock_unlock(&registry_lock);
	return value;
}

static int capture_hash(const void *obj, int flags)
{
	const struct drts_capture *capture = obj;
	return ast_str_hash((flags & OBJ_SEARCH_KEY) ? obj : capture->scope.bridge);
}

static int capture_bridge_cmp(void *obj, void *arg, int flags)
{
	const struct drts_capture *capture = obj;
	const struct drts_capture *other = arg;
	const char *key = (flags & OBJ_SEARCH_KEY) ? arg : other->scope.bridge;
	return strcmp(capture->scope.bridge, key) ? 0 : CMP_MATCH | CMP_STOP;
}

static int capture_carrier_cmp(void *obj, void *arg, int flags)
{
	const struct drts_capture *capture = obj;
	(void) flags;
	return strcmp(capture->scope.carrier, arg) ? 0 : CMP_MATCH | CMP_STOP;
}

static struct drts_capture *find_bridge_capture(const char *bridge_id)
{
	RAII_VAR(struct ao2_container *, registry, registry_ref(), ao2_cleanup);
	return registry ? ao2_find(registry, bridge_id, OBJ_SEARCH_KEY) : NULL;
}

static struct drts_capture *find_carrier_capture(const char *carrier_id)
{
	RAII_VAR(struct ao2_container *, registry, registry_ref(), ao2_cleanup);
	return registry ? ao2_callback(registry, 0, capture_carrier_cmp, (void *) carrier_id) : NULL;
}

static int exact_slot_scope(const struct drts_capture *capture, const char *carrier_id, const char *peer_id)
{
	return carrier_id && peer_id &&
		!strcmp(capture->scope.carrier, carrier_id) &&
		!strcmp(capture->scope.peer, peer_id);
}

static void fail_capture(struct drts_capture *capture)
{
	atomic_store(&capture->failed, true);
	ast_cond_signal(&capture->ready);
}

int AST_OPTIONAL_API_NAME(ast_drts_paired_recording_is_armed)(
	const char *bridge_id, const char *carrier_id, const char *peer_id,
	const struct drts_paired_clock_window *window)
{
	RAII_VAR(struct drts_capture *, capture, find_bridge_capture(bridge_id), ao2_cleanup);
	int armed;

	if (!capture || !exact_slot_scope(capture, carrier_id, peer_id) ||
		atomic_load(&capture->failed) || atomic_load(&capture->departed)) {
		return 0;
	}
	if (!window) {
		return 1;
	}
	ast_mutex_lock(&capture->slot_lock);
	armed = !atomic_load(&capture->failed) && !capture->timeline.carrier_departed &&
		!capture->ending &&
		(!capture->timeline.closing || window->first_sample < capture->timeline.closing_sample);
	ast_mutex_unlock(&capture->slot_lock);
	return armed;
}

void AST_OPTIONAL_API_NAME(ast_drts_paired_recording_written_slot)(
	const char *bridge_id, const char *carrier_id, const char *peer_id,
	const struct drts_paired_clock_window *window, const int16_t *inbound,
	const int16_t *outbound, uint16_t sequence, uint32_t timestamp)
{
	RAII_VAR(struct drts_capture *, capture, find_bridge_capture(bridge_id), ao2_cleanup);
	struct drts_pcm_slot *slot;

	if (!capture || atomic_load(&capture->failed) || atomic_load(&capture->departed) ||
		(carrier_id && !exact_slot_scope(capture, carrier_id, peer_id))) {
		return;
	}
	/* The writer releases this lock before taking spool_lock or doing file I/O. */
	ast_mutex_lock(&capture->slot_lock);
	if (!atomic_load(&capture->failed) && !capture->timeline.carrier_departed && !capture->ending) {
		if (!inbound || !outbound) {
			if (carrier_id) {
				drts_capture_note_write_failure(&capture->timeline);
			} else {
				drts_capture_note_gap(&capture->timeline, window);
			}
		} else if (!carrier_id) {
			drts_capture_note_gap(&capture->timeline, NULL);
		} else if (capture->pending == SLOT_QUEUE_LEN) {
			capture->timeline.invalid = true;
		} else if (drts_capture_accept_window(&capture->timeline, window, sequence, timestamp)) {
			slot = &capture->slots[(capture->first_pending + capture->pending) % SLOT_QUEUE_LEN];
			memcpy(slot->inbound, inbound, sizeof(slot->inbound));
			memcpy(slot->outbound, outbound, sizeof(slot->outbound));
			++capture->pending;
		}
		if (capture->timeline.invalid) {
			fail_capture(capture);
		}
	}
	ast_cond_signal(&capture->ready);
	ast_mutex_unlock(&capture->slot_lock);
}

/* Asterisk also leaves a bridge or Stasis on live app/dialplan moves.
 * ASYNCGOTO, an unbridge, or TIMEOUT alone do not terminate the channel. */
static bool terminal_hangup(struct ast_channel *channel)
{
	const int required = AST_SOFTHANGUP_DEV | AST_SOFTHANGUP_EXPLICIT |
		AST_SOFTHANGUP_SHUTDOWN | AST_SOFTHANGUP_APPUNLOAD | AST_SOFTHANGUP_HANGUP_EXEC;
	int flags;

	ast_channel_lock(channel);
	flags = ast_channel_softhangup_internal_flag(channel);
	ast_channel_unlock(channel);
	return (flags & required) != 0;
}

void AST_OPTIONAL_API_NAME(ast_drts_paired_recording_closing_window)(
	const char *bridge_id, struct ast_channel *channel,
	const struct drts_paired_clock_window *window)
{
	const char *channel_id = channel ? ast_channel_uniqueid(channel) : NULL;
	RAII_VAR(struct drts_capture *, capture, find_bridge_capture(bridge_id), ao2_cleanup);
	bool carrier, carrier_hung_up;

	if (!capture || !channel_id) {
		return;
	}
	carrier = !strcmp(channel_id, capture->scope.carrier);
	if (!carrier && strcmp(channel_id, capture->scope.peer)) {
		return;
	}
	carrier_hung_up = carrier && terminal_hangup(channel);
	ast_mutex_lock(&capture->slot_lock);
	if (carrier && !carrier_hung_up) {
		capture->timeline.invalid = true;
	} else {
		drts_capture_note_closing(&capture->timeline, carrier, window);
	}
	if (capture->timeline.invalid) {
		fail_capture(capture);
	}
	ast_mutex_unlock(&capture->slot_lock);
}

void AST_OPTIONAL_API_NAME(ast_drts_paired_recording_leg_departed)(
	const char *bridge_id, struct ast_channel *channel)
{
	const char *channel_id = ast_channel_uniqueid(channel);
	RAII_VAR(struct drts_capture *, capture, find_bridge_capture(bridge_id), ao2_cleanup);
	bool carrier, carrier_hung_up;

	if (!capture) {
		return;
	}
	carrier = !strcmp(channel_id, capture->scope.carrier);
	if (!carrier && strcmp(channel_id, capture->scope.peer)) {
		return;
	}
	carrier_hung_up = carrier && terminal_hangup(channel);
	ast_mutex_lock(&capture->slot_lock);
	drts_capture_note_departure(&capture->timeline, carrier);
	if (carrier) {
		if (!carrier_hung_up) {
			fail_capture(capture);
		}
		atomic_store(&capture->departed, true);
	}
	if (capture->timeline.invalid) {
		fail_capture(capture);
	}
	ast_mutex_unlock(&capture->slot_lock);
}

void AST_OPTIONAL_API_NAME(ast_drts_paired_recording_stasis_end)(
	struct ast_channel *channel, const struct timeval *timestamp)
{
	RAII_VAR(struct drts_capture *, capture,
		find_carrier_capture(ast_channel_uniqueid(channel)), ao2_cleanup);
	bool hung_up;

	if (!capture) {
		return;
	}
	hung_up = terminal_hangup(channel);
	ast_mutex_lock(&capture->slot_lock);
	if (!capture->ending) {
		capture->stasis_end = *timestamp;
		capture->ending = true;
		if (!capture->timeline.carrier_departed || !hung_up) {
			fail_capture(capture);
		}
		ast_cond_signal(&capture->ready);
	}
	ast_mutex_unlock(&capture->slot_lock);
}

static int format_utc_ms(struct timeval value, char out[25])
{
	struct tm utc;
	size_t written;
	unsigned int fraction;
	if (value.tv_usec < 0 || value.tv_usec >= 1000000 ||
		!gmtime_r(&value.tv_sec, &utc)) {
		return -1;
	}
	written = strftime(out, 20, "%Y-%m-%dT%H:%M:%S", &utc);
	if (written != 19) {
		return -1;
	}
	fraction = (unsigned int) value.tv_usec / 1000;
	return snprintf(out + written, 6, ".%03uZ", fraction) == 5 ? 0 : -1;
}

static int format_cursor(struct drts_capture *capture, char *out, size_t size,
	uint64_t terminal_cutoff, const char *stasis_end)
{
	static const char hex[] = "0123456789abcdef";
	struct drts_sha256_ctx sha = capture->digest;
	unsigned char digest[32];
	char text[65], suffix[160] = "";
	unsigned int i;
	int written;

	if (terminal_cutoff) {
		written = snprintf(suffix, sizeof(suffix),
			",\"terminal\":true,\"terminalCutoff\":{\"carrierEndSample\":%" PRIu64 ",\"stasisEndAt\":\"%s\"}",
			terminal_cutoff, stasis_end);
		if (written < 0 || (size_t) written >= sizeof(suffix)) {
			return -1;
		}
	}
	drts_sha256_final(&sha, digest);
	for (i = 0; i < sizeof(digest); ++i) {
		text[i * 2] = hex[digest[i] >> 4];
		text[i * 2 + 1] = hex[digest[i] & 15];
	}
	text[64] = '\0';
	written = snprintf(out, size,
		"{\"captureId\":\"%s\",\"carrierChannelId\":\"%s\",\"rateHz\":%d,"
		"\"sampleZeroUtc\":\"%s\",\"committedSamples\":%" PRIu64 ",\"prefixSha256\":\"%s\",\"gapFree\":true%s}",
		capture->capture_id, capture->scope.carrier, DRTS_PAIRED_RATE_HZ,
		capture->sample_zero, capture->committed, text, suffix);
	return written < 0 || (size_t) written >= size ? -1 : 0;
}

static int append_slot(struct drts_capture *capture, const struct drts_pcm_slot *slot)
{
	uint8_t pcm[DRTS_PAIRED_WINDOW_SAMPLES * 4];
	unsigned int i;

	for (i = 0; i < DRTS_PAIRED_WINDOW_SAMPLES; ++i) {
		uint16_t in = (uint16_t) slot->inbound[i], out = (uint16_t) slot->outbound[i];
		pcm[i * 4] = in & 255;
		pcm[i * 4 + 1] = in >> 8;
		pcm[i * 4 + 2] = out & 255;
		pcm[i * 4 + 3] = out >> 8;
	}
	if (fwrite(pcm, 1, sizeof(pcm), capture->pcm) != sizeof(pcm) || fflush(capture->pcm)) {
		return -1;
	}
	drts_sha256_update(&capture->digest, pcm, sizeof(pcm));
	capture->committed += DRTS_PAIRED_WINDOW_SAMPLES;
	return 0;
}

static int publish_cursor(struct drts_capture *capture, uint64_t cutoff, const char *stasis_end)
{
	char json[1024], temp[PATH_MAX], final[PATH_MAX];
	int fd, result, length;
	FILE *file;

	if (format_cursor(capture, json, sizeof(json), cutoff, stasis_end)) {
		return -1;
	}
	length = snprintf(final, sizeof(final), "%s/%s-final.raw", ast_config_AST_RECORDING_DIR, capture->capture_id);
	if (length < 0 || (size_t) length >= sizeof(final)) {
		return -1;
	}
	length = snprintf(temp, sizeof(temp), "%s/%s-final.tmp.XXXXXX", ast_config_AST_RECORDING_DIR, capture->capture_id);
	if (length < 0 || (size_t) length >= sizeof(temp) || (fd = mkstemp(temp)) < 0) {
		return -1;
	}
	file = fdopen(fd, "w");
	if (!file) {
		close(fd);
		unlink(temp);
		return -1;
	}
	result = fputs(json, file) == EOF || fflush(file) || fsync(fd);
	if (fclose(file) || result || link(temp, final)) {
		unlink(temp);
		return -1;
	}
	unlink(temp);
	return 0;
}

static void finish_spool(struct drts_capture *capture,
	const struct drts_capture_timeline *timeline, const struct timeval *observed_end)
{
	uint64_t cutoff;
	char stasis_end[25];
	int failed;

	failed = atomic_load(&capture->failed) ||
		!drts_capture_terminal_cutoff(timeline, capture->committed, observed_end, &cutoff) ||
		format_utc_ms(*observed_end, stasis_end) ||
		fflush(capture->pcm) || fsync(fileno(capture->pcm));
	if (fclose(capture->pcm) || failed || publish_cursor(capture, cutoff, stasis_end)) {
		atomic_store(&capture->failed, true);
	} else {
		capture->published = true;
	}
	capture->pcm = NULL;
}

static void *capture_writer(void *arg)
{
	struct drts_capture *capture = arg;
	const time_t deadline = time(NULL) + CAPTURE_TIMEOUT_SECONDS;
	struct ao2_container *registry;
	struct drts_capture_timeline sealed_timeline;
	struct timeval sealed_stasis_end;

	for (;;) {
		struct drts_pcm_slot slot;
		struct timeval first_utc;

		ast_mutex_lock(&capture->slot_lock);
		while (!capture->pending && !capture->ending && !atomic_load(&capture->failed)) {
			struct timespec check = { .tv_sec = time(NULL) + 1 };
			if (check.tv_sec > deadline) {
				fail_capture(capture);
				break;
			}
			ast_cond_timedwait(&capture->ready, &capture->slot_lock, &check);
		}
		if (atomic_load(&capture->failed) || (!capture->pending && capture->ending)) {
			capture->ending = true;
			sealed_timeline = capture->timeline;
			sealed_stasis_end = capture->stasis_end;
			ast_mutex_unlock(&capture->slot_lock);
			break;
		}
		slot = capture->slots[capture->first_pending];
		first_utc = capture->timeline.first_utc;
		capture->first_pending = (capture->first_pending + 1) % SLOT_QUEUE_LEN;
		--capture->pending;
		ast_mutex_unlock(&capture->slot_lock);

		ast_mutex_lock(&capture->spool_lock);
		if ((!capture->committed && format_utc_ms(first_utc, capture->sample_zero)) ||
			append_slot(capture, &slot)) {
			fail_capture(capture);
		}
		ast_mutex_unlock(&capture->spool_lock);
	}

	ast_mutex_lock(&capture->spool_lock);
	finish_spool(capture, &sealed_timeline, &sealed_stasis_end);
	ast_mutex_unlock(&capture->spool_lock);
	registry = registry_ref();
	if (registry) {
		ao2_unlink(registry, capture);
		ao2_ref(registry, -1);
	}
	ao2_ref(capture, -1);
	ast_module_unref(AST_MODULE_SELF);
	return NULL;
}

static bool safe_channel_id(const char *id)
{
	return id && *id && strlen(id) < AST_MAX_UNIQUEID &&
		!id[strspn(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:-")];
}

static bool valid_capture_id(const char *value)
{
	unsigned int i;
	if (!value || strlen(value) != CAPTURE_UUID_LEN) {
		return false;
	}
	for (i = 0; i < CAPTURE_UUID_LEN; ++i) {
		if (i == 8 || i == 13 || i == 18 || i == 23) {
			if (value[i] != '-') {
				return false;
			}
		} else if (!strchr("0123456789abcdef", value[i])) {
			return false;
		}
	}
	return true;
}

/* The caller holds the bridge lock. Confirm the actual carrier and the
 * exact ExternalMedia channel are both participating. */
static int read_bridge_scope(struct ast_bridge *bridge, struct ast_channel *channel, struct drts_scope *out)
{
	struct ast_bridge_channel *leg;
	const char *carrier = NULL, *peer = NULL;

	if (!ast_test_flag(&bridge->feature_flags, AST_BRIDGE_FLAG_DRTS_PAIRED) ||
		bridge->num_channels != 2 || strcmp(bridge->technology->name, "softmix") ||
		!safe_channel_id(bridge->uniqueid)) {
		return -1;
	}
	AST_LIST_TRAVERSE(&bridge->channels, leg, entry) {
		const struct ast_channel_tech *tech = ast_channel_tech(leg->chan);

		if (!safe_channel_id(ast_channel_uniqueid(leg->chan)) || !tech || leg->suspended) {
			return -1;
		}
		if (leg->chan == channel && !strcmp(tech->type, "PJSIP")) {
			carrier = ast_channel_uniqueid(leg->chan);
		} else if (leg->chan != channel && !strcasecmp(tech->type, "WebSocket")) {
			peer = ast_channel_uniqueid(leg->chan);
		}
	}
	if (!carrier || !peer || !strcmp(carrier, peer)) {
		return -1;
	}
	ast_copy_string(out->bridge, bridge->uniqueid, sizeof(out->bridge));
	ast_copy_string(out->carrier, carrier, sizeof(out->carrier));
	ast_copy_string(out->peer, peer, sizeof(out->peer));
	return 0;
}

static void capture_destroy(void *data)
{
	struct drts_capture *capture = data;

	if (capture->pcm) {
		fclose(capture->pcm);
	}
	if (!capture->published && capture->pcm_path[0]) {
		unlink(capture->pcm_path);
	}
	ast_mutex_destroy(&capture->spool_lock);
	ast_cond_destroy(&capture->ready);
	ast_mutex_destroy(&capture->slot_lock);
}

static struct drts_capture *capture_alloc(const struct drts_scope *scope, const char *id)
{
	struct drts_capture *capture = ao2_alloc(sizeof(*capture), capture_destroy);
	int fd, length;
	if (!capture) {
		return NULL;
	}
	ast_mutex_init(&capture->slot_lock);
	ast_cond_init(&capture->ready, NULL);
	ast_mutex_init(&capture->spool_lock);
	atomic_init(&capture->failed, false);
	atomic_init(&capture->departed, false);
	capture->scope = *scope;
	ast_copy_string(capture->capture_id, id, sizeof(capture->capture_id));
	drts_sha256_init(&capture->digest);
	length = snprintf(capture->pcm_path, sizeof(capture->pcm_path), "%s/%s.raw", ast_config_AST_RECORDING_DIR, id);
	if (length < 0 || (size_t) length >= sizeof(capture->pcm_path) ||
		(fd = open(capture->pcm_path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600)) < 0) {
		capture->pcm_path[0] = '\0';
		ao2_ref(capture, -1);
		return NULL;
	}
	capture->pcm = fdopen(fd, "wb");
	if (!capture->pcm) {
		close(fd);
		ao2_ref(capture, -1);
		return NULL;
	}
	return capture;
}

static int link_unique_carrier(struct ao2_container *registry, struct drts_capture *capture)
{
	struct drts_capture *existing;
	int linked;

	ao2_lock(registry);
	existing = ao2_callback(registry, OBJ_NOLOCK, capture_carrier_cmp, capture->scope.carrier);
	linked = !existing && ao2_link_flags(registry, capture, OBJ_NOLOCK);
	ao2_unlock(registry);
	ao2_cleanup(existing);
	return linked ? 0 : -1;
}

static int recording_write(struct ast_channel *channel, const char *cmd, char *data, const char *id)
{
	RAII_VAR(struct ao2_container *, registry, registry_ref(), ao2_cleanup);
	RAII_VAR(struct ast_bridge *, bridge, NULL, ao2_cleanup);
	RAII_VAR(struct drts_capture *, capture, NULL, ao2_cleanup);
	struct drts_scope scope, rechecked;
	pthread_t thread;
	int result;
	(void) cmd;
	(void) data;

	if (!registry || !channel || !valid_capture_id(id) || !(bridge = ast_channel_get_bridge(channel))) {
		return -1;
	}
	ast_bridge_lock(bridge);
	result = read_bridge_scope(bridge, channel, &scope);
	ast_bridge_unlock(bridge);
	if (result) {
		return -1;
	}
	capture = ao2_find(registry, scope.bridge, OBJ_SEARCH_KEY);
	if (capture) {
		bool closing;
		ast_mutex_lock(&capture->slot_lock);
		closing = capture->timeline.closing;
		ast_mutex_unlock(&capture->slot_lock);
		return strcmp(capture->capture_id, id) || !exact_slot_scope(capture, scope.carrier, scope.peer)
			|| atomic_load(&capture->failed) || atomic_load(&capture->departed) || closing ? -1 : 0;
	}
	if (drts_take_paired_recording_grant(channel, id) || !(capture = capture_alloc(&scope, id))) {
		return -1;
	}
	ast_bridge_lock(bridge);
	result = read_bridge_scope(bridge, channel, &rechecked) ||
		!exact_slot_scope(capture, rechecked.carrier, rechecked.peer) ||
		link_unique_carrier(registry, capture);
	ast_bridge_unlock(bridge);
	if (result) {
		return -1;
	}
	ast_module_ref(AST_MODULE_SELF);
	ao2_ref(capture, +1);
	if (ast_pthread_create_detached_background(&thread, NULL, capture_writer, capture)) {
		fail_capture(capture);
		ao2_unlink(registry, capture);
		ao2_ref(capture, -1);
		ast_module_unref(AST_MODULE_SELF);
		return -1;
	}
	return 0;
}

static int recording_read(struct ast_channel *channel, const char *cmd, char *data, char *out, size_t size)
{
	RAII_VAR(struct drts_capture *, capture, NULL, ao2_cleanup);
	int result = -1;
	(void) cmd;
	(void) data;
	if (!channel || !(capture = find_carrier_capture(ast_channel_uniqueid(channel)))) {
		return -1;
	}
	ast_mutex_lock(&capture->spool_lock);
	if (capture->pcm && capture->committed && !atomic_load(&capture->failed)) {
		result = format_cursor(capture, out, size, 0, NULL);
	}
	ast_mutex_unlock(&capture->spool_lock);
	return result;
}

static struct ast_custom_function paired_recording = {
	.name = "DRTS_PAIRED_RECORDING",
	.read = recording_read,
	.write = recording_write,
};

static int load_module(void)
{
	struct ao2_container *registry = ao2_container_alloc_hash(
		AO2_ALLOC_OPT_LOCK_MUTEX, AO2_CONTAINER_ALLOC_OPT_DUPS_REJECT, 53,
		capture_hash, NULL, capture_bridge_cmp);
	if (!registry) {
		return AST_MODULE_LOAD_DECLINE;
	}
	if (ast_custom_function_register(&paired_recording)) {
		ao2_ref(registry, -1);
		return AST_MODULE_LOAD_DECLINE;
	}
	ast_rwlock_wrlock(&registry_lock);
	captures = registry;
	ast_rwlock_unlock(&registry_lock);
	return AST_MODULE_LOAD_SUCCESS;
}

static int unload_module(void)
{
	struct ao2_container *registry;
	ast_custom_function_unregister(&paired_recording);
	ast_rwlock_wrlock(&registry_lock);
	registry = captures;
	captures = NULL;
	ast_rwlock_unlock(&registry_lock);
	ao2_cleanup(registry);
	return 0;
}

AST_MODULE_INFO_STANDARD(ASTERISK_GPL_KEY, "DRTS paired dual-leg RTP recording cursor");
