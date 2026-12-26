#ifndef DRTS_PAIRED_CAPTURE_TIMELINE_H
#define DRTS_PAIRED_CAPTURE_TIMELINE_H

#include <stdbool.h>
#include <stdint.h>
#include <sys/time.h>
#include "asterisk/drts_paired_clock.h"

#define DRTS_CAPTURE_SAMPLES_PER_MS (DRTS_PAIRED_RATE_HZ / 1000)
#define DRTS_CAPTURE_MAX_SAMPLES (DRTS_PAIRED_RATE_HZ * 15 * 60)

struct drts_capture_timeline {
	struct timeval epoch;
	struct timeval first_utc;
	struct timeval closing_epoch;
	uint64_t first_sample;
	uint64_t next_sample;
	uint64_t skipped_through_sample;
	uint64_t closing_sample;
	uint32_t last_rtp_timestamp;
	uint16_t last_rtp_sequence;
	bool started;
	bool closing;
	bool carrier_departed;
	bool invalid;
};

static inline bool drts_capture_time_us(struct timeval value, uint64_t *out)
{
	if (value.tv_sec < 0 || value.tv_usec < 0 || value.tv_usec >= 1000000 ||
		(uint64_t) value.tv_sec > (UINT64_MAX - (uint64_t) value.tv_usec) / 1000000) {
		return false;
	}
	*out = (uint64_t) value.tv_sec * 1000000 + (uint64_t) value.tv_usec;
	return true;
}

static inline bool drts_capture_epoch_equal(struct timeval a, struct timeval b)
{
	return a.tv_sec == b.tv_sec && a.tv_usec == b.tv_usec;
}

static inline uint64_t drts_capture_window_missed_start(const struct drts_paired_clock_window *window)
{
	return window->first_sample - (window->expirations - 1) * DRTS_PAIRED_WINDOW_SAMPLES;
}

static inline bool drts_capture_window_valid(const struct drts_paired_clock_window *window)
{
	uint64_t epoch, start;
	if (!window || !window->expirations || window->first_sample % DRTS_PAIRED_WINDOW_SAMPLES ||
		window->expirations - 1 > window->first_sample / DRTS_PAIRED_WINDOW_SAMPLES ||
		!drts_capture_time_us(window->utc_epoch, &epoch) ||
		!drts_capture_time_us(window->utc_start, &start) ||
		epoch % 1000 || start < epoch ||
		window->first_sample > UINT64_MAX - DRTS_PAIRED_WINDOW_SAMPLES) {
		return false;
	}
	const uint64_t offset_us = start - epoch;
	return offset_us % 1000 == 0 &&
		offset_us / 1000 <= UINT64_MAX / DRTS_CAPTURE_SAMPLES_PER_MS &&
		offset_us / 1000 * DRTS_CAPTURE_SAMPLES_PER_MS == window->first_sample;
}

/* This is called only for a carrier and peer already matched by the native
 * provider. The window must have one proven G.711 RTP submission. */
static inline bool drts_capture_accept_window(struct drts_capture_timeline *timeline,
	const struct drts_paired_clock_window *window,
	uint16_t sequence, uint32_t timestamp)
{
	if (timeline->invalid || timeline->carrier_departed) {
		return false;
	}
	if (!drts_capture_window_valid(window) || window->first_sample < timeline->skipped_through_sample ||
		(timeline->closing &&
			(!drts_capture_epoch_equal(window->utc_epoch, timeline->closing_epoch) ||
			window->first_sample >= timeline->closing_sample)) ||
		(timeline->started &&
			(window->expirations != 1 ||
			window->first_sample != timeline->next_sample ||
			!drts_capture_epoch_equal(window->utc_epoch, timeline->epoch) ||
			window->first_sample - timeline->first_sample >
				DRTS_CAPTURE_MAX_SAMPLES - DRTS_PAIRED_WINDOW_SAMPLES ||
			sequence != (uint16_t) (timeline->last_rtp_sequence + 1) ||
			timestamp != timeline->last_rtp_timestamp + (uint32_t) DRTS_PAIRED_WINDOW_SAMPLES))) {
		timeline->invalid = true;
		return false;
	}

	if (!timeline->started) {
		timeline->started = true;
		timeline->epoch = window->utc_epoch;
		timeline->first_sample = window->first_sample;
		timeline->first_utc = window->utc_start;
	}
	timeline->next_sample = window->first_sample + DRTS_PAIRED_WINDOW_SAMPLES;
	timeline->last_rtp_sequence = sequence;
	timeline->last_rtp_timestamp = timestamp;
	return true;
}

/* Once the carrier has left the bridge, the mixer may report empty slots
 * while the PBX handles teardown. They are outside this capture. A NULL
 * window marks a fatal clock or bridge-scope error (e.g. third leg, binaural,
 * rate/interval mismatch) that invalidates the capture before real carrier
 * departure even while closing is active. */
static inline void drts_capture_note_gap(struct drts_capture_timeline *timeline,
	const struct drts_paired_clock_window *window)
{
	if (timeline->carrier_departed || timeline->invalid) {
		return;
	}
	if (timeline->closing && drts_capture_window_valid(window) &&
		drts_capture_epoch_equal(window->utc_epoch, timeline->closing_epoch) &&
		drts_capture_window_missed_start(window) >= timeline->closing_sample) {
		return;
	}
	if (timeline->started || !drts_capture_window_valid(window)) {
		timeline->invalid = true;
		return;
	}
	const uint64_t missed_through = window->first_sample + DRTS_PAIRED_WINDOW_SAMPLES;
	if (missed_through > timeline->skipped_through_sample) {
		timeline->skipped_through_sample = missed_through;
	}
}

/* A paired carrier window whose queueing or RTP write failed invalidates the
 * capture even before the first window is committed, unlike a leading empty
 * softmix tick. Once the carrier has actually left the bridge, trailing
 * notifications are outside this capture. */
static inline void drts_capture_note_write_failure(struct drts_capture_timeline *timeline)
{
	if (timeline->carrier_departed || timeline->invalid) {
		return;
	}
	timeline->invalid = true;
}

/* Record that the carrier entered terminal hangup at or before `window`.
 * Earlier in-flight windows (first_sample < closing_sample) are still judged
 * on their real write outcome so neither a proven tail window is dropped nor
 * a real write failure/gap is masked by an earlier softmix tick. */
static inline void drts_capture_note_closing(struct drts_capture_timeline *timeline,
	bool is_carrier, const struct drts_paired_clock_window *window)
{
	if (timeline->carrier_departed || timeline->invalid) {
		return;
	}
	if (!is_carrier || !drts_capture_window_valid(window)) {
		timeline->invalid = true;
		return;
	}
	if (timeline->started &&
		(window->first_sample < timeline->next_sample ||
		!drts_capture_epoch_equal(window->utc_epoch, timeline->epoch))) {
		timeline->invalid = true;
		return;
	}
	if (timeline->closing && !drts_capture_epoch_equal(window->utc_epoch, timeline->closing_epoch)) {
		timeline->invalid = true;
		return;
	}
	if (window->expirations > 1 && timeline->started &&
		(!timeline->closing || drts_capture_window_missed_start(window) < timeline->closing_sample)) {
		timeline->invalid = true;
		return;
	}
	if (!timeline->closing) {
		timeline->closing = true;
		timeline->closing_sample = window->first_sample;
		timeline->closing_epoch = window->utc_epoch;
	} else if (window->first_sample < timeline->closing_sample) {
		timeline->closing_sample = window->first_sample;
	}
}

/* The matching carrier must leave first. Loss of the peer while the carrier
 * is still bridged means the recording source became incomplete. */
static inline void drts_capture_note_departure(struct drts_capture_timeline *timeline,
	bool is_carrier)
{
	if (timeline->carrier_departed) {
		return;
	}
	if (is_carrier) {
		if (timeline->closing && (!timeline->started || timeline->next_sample != timeline->closing_sample)) {
			timeline->invalid = true;
		}
		timeline->carrier_departed = true;
	} else {
		timeline->invalid = true;
	}
}

/* Use the proven last sample as the media cutoff. StasisEnd is independent
 * evidence for closing this carrier, with its timestamp checked separately. */
static inline bool drts_capture_terminal_cutoff(const struct drts_capture_timeline *timeline,
	uint64_t committed_samples, const struct timeval *stasis_end, uint64_t *cutoff_sample)
{
	uint64_t origin_us, end_us;
	if (timeline->invalid || !timeline->started || !timeline->carrier_departed ||
		(timeline->closing && timeline->next_sample != timeline->closing_sample) ||
		timeline->next_sample <= timeline->first_sample ||
		committed_samples != timeline->next_sample - timeline->first_sample ||
		committed_samples > DRTS_CAPTURE_MAX_SAMPLES || !stasis_end ||
		!drts_capture_time_us(timeline->first_utc, &origin_us) ||
		!drts_capture_time_us(*stasis_end, &end_us) || end_us < origin_us ||
		(end_us - origin_us) / 1000 < committed_samples / DRTS_CAPTURE_SAMPLES_PER_MS) {
		return false;
	}
	*cutoff_sample = committed_samples;
	return true;
}

#endif
