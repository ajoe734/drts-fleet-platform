#include <assert.h>
#include <poll.h>
#include <stdio.h>
#include "asterisk/drts_paired_clock.h"
#include "paired-sample-window.h"

static void deterministic_windows(void)
{
	struct drts_paired_clock clock = { .fd = -1, .utc_epoch = { 1700000000, 980000 } };
	struct drts_paired_clock_window window;
	assert(drts_paired_clock_advance(&clock, 1, &window) == 0);
	assert(window.first_sample == 0 && window.utc_start.tv_sec == 1700000000 &&
		window.utc_start.tv_usec == 980000 && window.expirations == 1);
	assert(drts_paired_clock_advance(&clock, 1, &window) == 0);
	assert(window.first_sample == 160 && window.utc_start.tv_sec == 1700000001 && window.utc_start.tv_usec == 0);
	assert(drts_paired_clock_advance(&clock, 3, &window) == 0);
	assert(window.first_sample == 640 && window.utc_start.tv_sec == 1700000001 &&
		window.utc_start.tv_usec == 60000 && window.expirations == 3);
	assert(drts_paired_clock_advance(&clock, 0, &window) == -1);
	assert(errno == EOVERFLOW && clock.elapsed_windows == 5);
	assert(drts_paired_clock_advance(&clock, UINT64_MAX, &window) == -1);
	assert(errno == EOVERFLOW && clock.elapsed_windows == 5);
}

static void read_disarmed_clock(void)
{
	int fds[2];
	assert(pipe(fds) == 0);
	assert(close(fds[1]) == 0);
	struct drts_paired_clock clock = { .fd = fds[0] };
	struct drts_paired_clock_window window;
	assert(drts_paired_clock_read(&clock, &window) == -1 && errno == ECANCELED);
	drts_paired_clock_close(&clock);
	assert(clock.fd == -1 && clock.elapsed_windows == 0);
}

#ifdef HAVE_TIMERFD
static uint64_t timeval_us(struct timeval value)
{
	return (uint64_t) value.tv_sec * 1000000ULL + (uint64_t) value.tv_usec;
}

static void assert_window_ended_before_now(const struct drts_paired_clock_window *window)
{
	struct timespec now;
	uint64_t now_us, window_end_us;
	assert(clock_gettime(CLOCK_REALTIME, &now) == 0);
	now_us = (uint64_t) now.tv_sec * 1000000ULL + (uint64_t) (now.tv_nsec / 1000L);
	window_end_us = timeval_us(window->utc_start) + DRTS_PAIRED_INTERVAL_MS * 1000ULL;
	assert(now_us >= window_end_us);
}

static void actual_linux_timerfd(void)
{
	struct drts_paired_clock clock = { .fd = -1 };
	struct drts_paired_clock_window initial, delayed;
	struct timespec pause = { .tv_nsec = 85000000 };
	assert(drts_paired_clock_open(&clock) == 0);
	struct pollfd descriptor = { .fd = clock.fd, .events = POLLIN };
	assert(poll(&descriptor, 1, 1000) == 1);
	assert(drts_paired_clock_read(&clock, &initial) == 0);
	assert_window_ended_before_now(&initial);
	assert(initial.first_sample == (initial.expirations - 1) * DRTS_PAIRED_WINDOW_SAMPLES);
	assert(clock.utc_epoch.tv_usec % (DRTS_PAIRED_INTERVAL_MS * 1000) == 0);

	struct drts_sample_pairer pairer = { 0 };
	struct drts_indexed_pair pair;
	int16_t inbound[DRTS_PAIRED_WINDOW_SAMPLES] = { 250 };
	int16_t outbound[DRTS_PAIRED_WINDOW_SAMPLES] = { -600 };
	assert(drts_pair_offer(&pairer, DRTS_PAIR_INBOUND, initial.first_sample, inbound, DRTS_PAIRED_WINDOW_SAMPLES));
	assert(drts_pair_offer(&pairer, DRTS_PAIR_OUTBOUND, initial.first_sample, outbound, DRTS_PAIRED_WINDOW_SAMPLES));
	assert(drts_pair_take(&pairer, &pair) == DRTS_PAIR_READY);
	assert(pair.inbound[0] == 250 && pair.outbound[0] == -600);
	while (nanosleep(&pause, &pause) < 0) assert(errno == EINTR);
	assert(poll(&descriptor, 1, 1000) == 1);
	assert(drts_paired_clock_read(&clock, &delayed) == 0 && delayed.expirations >= 3);
	assert_window_ended_before_now(&delayed);
	assert(delayed.first_sample - initial.first_sample == delayed.expirations * DRTS_PAIRED_WINDOW_SAMPLES);
	assert(!drts_pair_offer(&pairer, DRTS_PAIR_INBOUND, delayed.first_sample, inbound, DRTS_PAIRED_WINDOW_SAMPLES));
	assert(drts_pair_take(&pairer, &pair) == DRTS_PAIR_DISCONTINUITY);
	assert((delayed.utc_start.tv_sec - initial.utc_start.tv_sec) * 1000000 +
		delayed.utc_start.tv_usec - initial.utc_start.tv_usec == (long) delayed.expirations * 20000);
	printf("kernel timerfd: stalled loop read %lu expirations and skipped %lu intervening sample positions\n",
		(unsigned long) delayed.expirations,
		(unsigned long) (delayed.expirations - 1) * DRTS_PAIRED_WINDOW_SAMPLES);
	drts_paired_clock_close(&clock);
}
#endif

int main(void)
{
	deterministic_windows();
	read_disarmed_clock();
#ifdef HAVE_TIMERFD
	actual_linux_timerfd();
#else
	struct drts_paired_clock clock = { .fd = -1 };
	assert(drts_paired_clock_open(&clock) == -1 && errno == ENOTSUP && clock.fd == -1);
#endif
	puts("passed aligned UTC epoch, skipped positions, and closed/supported timer checks");
}
