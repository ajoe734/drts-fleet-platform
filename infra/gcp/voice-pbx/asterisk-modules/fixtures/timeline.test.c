#include <assert.h>
#include <stdio.h>
#include "paired-capture-timeline.h"

static struct drts_paired_clock_window slot(uint64_t first_sample)
{
	const long offset = (first_sample / 8) * 1000;
	return (struct drts_paired_clock_window) {
		.first_sample = first_sample,
		.utc_epoch = { .tv_sec=1700000000, .tv_usec=960000 },
		.utc_start = { .tv_sec=1700000000 + (960000+offset)/1000000,
			       .tv_usec=(960000+offset)%1000000 },
		.expirations=1,
	};
}

static struct drts_capture_timeline two_slots(void)
{
	struct drts_capture_timeline t = {0};
	struct drts_paired_clock_window first = slot(160), second = slot(320);
	assert(drts_capture_accept_window(&t, &first, UINT16_MAX, UINT32_MAX-159));
	assert(drts_capture_accept_window(&t, &second, 0, 0));
	return t;
}

int main(void)
{
	uint64_t cutoff = 0;
	struct timeval event = { .tv_sec=1700000001, .tv_usec=25000 };
	struct drts_paired_clock_window early=slot(0), first=slot(160), next=slot(480), gap=slot(640);
	struct drts_capture_timeline t = two_slots();
	assert(!drts_capture_terminal_cutoff(&t, 320, &event, &cutoff)); /* Stasis with no departure. */
	drts_capture_note_departure(&t,true);
	drts_capture_note_gap(&t, &next);  /* Empty mixer tick after the carrier leaves. */
	drts_capture_note_departure(&t,false);
	assert(!drts_capture_accept_window(&t, &next, 1,160));
	assert(!drts_capture_terminal_cutoff(&t, 160, &event, &cutoff)); /* Incomplete spool. */
	assert(drts_capture_terminal_cutoff(&t, 320, &event, &cutoff) && cutoff==320);
	/* Actual sample end for first_utc=1700000000.980000 + 320 samples (40 ms) is 1700000001.020000. */
	const long ok_usec[] = { 20000, 20001, 21000, 25000, 30000, 39000, 40000 };
	for (unsigned i = 0; i < sizeof(ok_usec) / sizeof(ok_usec[0]); ++i) {
		event.tv_sec = 1700000001;
		event.tv_usec = ok_usec[i];
		cutoff = 0;
		assert(drts_capture_terminal_cutoff(&t, 320, &event, &cutoff) && cutoff == 320);
	}
	const long bad_usec[] = { 19999, 19000, 0 };
	for (unsigned i = 0; i < sizeof(bad_usec) / sizeof(bad_usec[0]); ++i) {
		event.tv_sec = 1700000001;
		event.tv_usec = bad_usec[i];
		assert(!drts_capture_terminal_cutoff(&t, 320, &event, &cutoff)); /* Proof extends beyond end. */
	}
	assert(!drts_capture_terminal_cutoff(&t, 0, &event, &cutoff)); /* Zero committed samples. */

	t = (struct drts_capture_timeline) {0};
	drts_capture_note_gap(&t, &early);
	assert(drts_capture_accept_window(&t, &first, 9, 9000)); /* Start after leading gap. */
	t = (struct drts_capture_timeline) {0};
	drts_capture_note_gap(&t, &first);
	assert(!drts_capture_accept_window(&t, &early, 9, 9000) && t.invalid); /* Late pre-gap window. */

	t = two_slots();
	assert(!drts_capture_accept_window(&t, &gap, 1, 160) && t.invalid);
	t = two_slots();
	assert(!drts_capture_accept_window(&t, &next, 2, 160) && t.invalid); /* RTP seq gap. */
	t = two_slots();
	assert(!drts_capture_accept_window(&t, &next, 1, 320) && t.invalid); /* RTP timestamp gap. */
	t = two_slots();
	next.utc_epoch.tv_sec++;
	next.utc_start.tv_sec++;
	assert(!drts_capture_accept_window(&t, &next, 1, 160) && t.invalid); /* New clock generation. */

	t = two_slots();
	drts_capture_note_gap(&t, NULL);
	assert(t.invalid);
	t = two_slots();
	drts_capture_note_departure(&t,false);
	drts_capture_note_departure(&t,true);
	assert(t.invalid && !drts_capture_terminal_cutoff(&t, 320, &event, &cutoff));

	/* Closing window synchronization: earlier in-flight window stays accepted and
	 * earlier failures/gaps remain fatal, while windows >= closing_sample are ignored
	 * on gap and forbidden on accept. */
	next = slot(480);
	t = two_slots();
	drts_capture_note_closing(&t, true, &gap); /* next=480, closing=640 */
	assert(t.closing && t.closing_sample == 640 && !t.carrier_departed && !t.invalid);
	drts_capture_note_gap(&t, &gap); /* Empty mixer tick at closing_sample ignored. */
	assert(!t.invalid);
	assert(drts_capture_accept_window(&t, &next, 1, 160)); /* In-flight window 480 < 640 accepted. */
	assert(!drts_capture_accept_window(&t, &gap, 2, 320) && t.invalid); /* >= closing_sample forbidden. */

	t = two_slots();
	drts_capture_note_closing(&t, true, &gap);
	drts_capture_note_gap(&t, &next); /* Failure for in-flight window 480 < 640 stays fatal. */
	assert(t.invalid);

	t = two_slots();
	drts_capture_note_closing(&t, false, &next); /* Peer cannot close capture. */
	assert(t.invalid);

	t = two_slots();
	drts_capture_note_closing(&t, true, &first); /* Closing < next_sample (480) is invalid. */
	assert(t.invalid);

	event = (struct timeval){ .tv_sec=1700000001, .tv_usec=25000 };
	t = two_slots();
	drts_capture_note_closing(&t, true, &next);
	assert(!drts_capture_terminal_cutoff(&t, 320, &event, &cutoff)); /* Needs carrier_departed. */
	drts_capture_note_departure(&t, true);
	assert(drts_capture_terminal_cutoff(&t, 320, &event, &cutoff) && cutoff == 320);

	/* Round-3 checks: expirations underflow guard, no multi-expiration accepts,
	 * missed pre-close windows, epoch mismatch, unresolved gaps at departure,
	 * and scope errors (NULL window) while closing. */
	struct drts_paired_clock_window bad_exp = slot(0);
	bad_exp.expirations = 2;
	assert(!drts_capture_window_valid(&bad_exp)); /* expirations - 1 > first_sample / 160 */

	t = two_slots();
	next = slot(480);
	next.expirations = 2;
	assert(!drts_capture_accept_window(&t, &next, 1, 160) && t.invalid);

	t = two_slots();
	gap = slot(640);
	gap.expirations = 2; /* missed_start = 480 */
	drts_capture_note_closing(&t, true, &gap);
	assert(t.invalid);

	t = two_slots();
	next = slot(480);
	next.utc_epoch.tv_sec++;
	next.utc_start.tv_sec++;
	drts_capture_note_closing(&t, true, &next); /* Epoch mismatch after started. */
	assert(t.invalid);

	t = two_slots();
	next = slot(480);
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap);
	next.utc_epoch.tv_sec++;
	next.utc_start.tv_sec++;
	drts_capture_note_closing(&t, true, &next); /* Epoch mismatch after closing. */
	assert(t.invalid);

	t = two_slots();
	next = slot(480);
	struct drts_paired_clock_window w5_missed = slot(800);
	w5_missed.expirations = 2; /* missed_start = 640 >= closing_sample (480) */
	drts_capture_note_closing(&t, true, &next);
	assert(!t.invalid && t.closing_sample == 480);
	drts_capture_note_closing(&t, true, &w5_missed);
	assert(!t.invalid && t.closing_sample == 480);
	drts_capture_note_gap(&t, &w5_missed);
	assert(!t.invalid);

	t = two_slots();
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap);
	gap.expirations = 2; /* missed_start = 480 < closing_sample (640) */
	drts_capture_note_closing(&t, true, &gap);
	assert(t.invalid);

	t = two_slots();
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap);
	gap.expirations = 2; /* missed_start = 480 < closing_sample (640) */
	drts_capture_note_gap(&t, &gap);
	assert(t.invalid);

	t = two_slots();
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap); /* Unresolved [480, 640) */
	assert(!t.invalid && t.closing && t.closing_sample == 640);
	drts_capture_note_departure(&t, true);
	assert(t.invalid && !drts_capture_terminal_cutoff(&t, 320, &event, &cutoff));

	event = (struct timeval){ .tv_sec=1700000001, .tv_usec=65000 };
	t = two_slots();
	next = slot(480);
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap); /* Resolved by in-flight accept. */
	assert(drts_capture_accept_window(&t, &next, 1, 160));
	drts_capture_note_departure(&t, true);
	assert(!t.invalid && drts_capture_terminal_cutoff(&t, 480, &event, &cutoff) && cutoff == 480);

	t = two_slots();
	next = slot(480);
	gap = slot(640);
	drts_capture_note_closing(&t, true, &gap); /* Resolved by in-flight pre-write skip. */
	drts_capture_note_closing(&t, true, &next);
	drts_capture_note_departure(&t, true);
	assert(!t.invalid && drts_capture_terminal_cutoff(&t, 320, &event, &cutoff) && cutoff == 320);

	t = two_slots();
	next = slot(480);
	drts_capture_note_closing(&t, true, &next); /* Scope error (NULL window) while closing is fatal. */
	drts_capture_note_gap(&t, NULL);
	assert(t.invalid);

	t = two_slots();
	next = slot(480);
	drts_capture_note_closing(&t, true, &next);
	drts_capture_note_departure(&t, true);
	drts_capture_note_gap(&t, NULL); /* After carrier_departed, ignored. */
	assert(!t.invalid);

	/* Round-4 checks: paired write failure invalidates even before start, after a
	 * leading empty softmix tick, mid-call, and while closing; ignored after departure. */
	t = (struct drts_capture_timeline) {0};
	drts_capture_note_write_failure(&t);
	assert(t.invalid && !drts_capture_accept_window(&t, &first, 9, 9000));

	t = (struct drts_capture_timeline) {0};
	drts_capture_note_gap(&t, &early);
	assert(!t.invalid && t.skipped_through_sample == 160);
	drts_capture_note_write_failure(&t);
	assert(t.invalid && !drts_capture_accept_window(&t, &first, 9, 9000));

	t = two_slots();
	drts_capture_note_write_failure(&t);
	assert(t.invalid && !drts_capture_accept_window(&t, &next, 1, 160));

	t = two_slots();
	drts_capture_note_closing(&t, true, &next);
	drts_capture_note_write_failure(&t);
	assert(t.invalid && !drts_capture_terminal_cutoff(&t, 320, &event, &cutoff));

	event = (struct timeval){ .tv_sec=1700000001, .tv_usec=25000 };
	t = two_slots();
	drts_capture_note_closing(&t, true, &next);
	drts_capture_note_departure(&t, true);
	drts_capture_note_write_failure(&t); /* After carrier_departed, ignored. */
	assert(!t.invalid && drts_capture_terminal_cutoff(&t, 320, &event, &cutoff) && cutoff == 320);

	puts("passed carrier-before-peer departure, closing-window sync, missed-window and scope-error rejection, exact PCM cutoff, clock/RTP wrap and continuity, late trailing events, incomplete and invalid terminal rejection");
}
