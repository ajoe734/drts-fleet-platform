#include "paired-sample-window.h"
#include <assert.h>
#include <stdio.h>

static void samples(int16_t *pcm, size_t count, int16_t first)
{
    for (size_t i = 0; i < count; ++i) {
        pcm[i] = first + (int16_t)i;
    }
}

int main(void)
{
    int16_t inbound[168], outbound[168];
    struct drts_indexed_pair paired;
    struct drts_sample_pairer delayed = {0};
    struct drts_sample_pairer fractional = {0};
    struct drts_sample_pairer bounded = {0};

    samples(inbound, 160, 17);
    assert(drts_pair_offer(&delayed, DRTS_PAIR_INBOUND, 160, inbound, 160));
    samples(outbound, 160, -53);
    assert(drts_pair_offer(&delayed, DRTS_PAIR_OUTBOUND, 480, outbound, 160));
    assert(drts_pair_take(&delayed, &paired) == DRTS_PAIR_WAIT);

    samples(inbound, 160, 117);
    assert(drts_pair_offer(&delayed, DRTS_PAIR_INBOUND, 320, inbound, 160));
    assert(drts_pair_take(&delayed, &paired) == DRTS_PAIR_WAIT);
    samples(inbound, 160, 317);
    assert(drts_pair_offer(&delayed, DRTS_PAIR_INBOUND, 480, inbound, 160));
    assert(drts_pair_take(&delayed, &paired) == DRTS_PAIR_READY);
    assert(paired.first_sample == 480);
    assert(paired.inbound[0] == 317 && paired.inbound[159] == 476);
    assert(paired.outbound[0] == -53 && paired.outbound[159] == 106);

    samples(inbound, 160, 517);
    assert(drts_pair_offer(&delayed, DRTS_PAIR_INBOUND, 640, inbound, 160));
    assert(drts_pair_offer(&delayed, DRTS_PAIR_OUTBOUND, 640, outbound, 160));
    assert(drts_pair_take(&delayed, &paired) == DRTS_PAIR_READY && paired.first_sample == 640);
    assert(!drts_pair_offer(&delayed, DRTS_PAIR_INBOUND, 960, inbound, 160));
    assert(drts_pair_take(&delayed, &paired) == DRTS_PAIR_DISCONTINUITY);

    samples(inbound, 168, 1200);
    samples(outbound, 168, 2100);
    assert(drts_pair_offer(&fractional, DRTS_PAIR_INBOUND, 161, inbound, 168));
    assert(drts_pair_offer(&fractional, DRTS_PAIR_OUTBOUND, 163, outbound, 168));
    assert(drts_pair_take(&fractional, &paired) == DRTS_PAIR_READY);
    assert(paired.first_sample == 168);
    assert(paired.inbound[0] == 1207 && paired.outbound[0] == 2105);
    assert(paired.inbound[159] == 1366 && paired.outbound[159] == 2264);

    for (uint64_t i = 0; i < DRTS_PAIR_QUEUE_SAMPLES; i += 160) {
        assert(drts_pair_offer(&bounded, DRTS_PAIR_OUTBOUND, i, outbound, 160));
    }
    assert(!drts_pair_offer(&bounded, DRTS_PAIR_OUTBOUND, DRTS_PAIR_QUEUE_SAMPLES, outbound, 160));
    assert(drts_pair_take(&bounded, &paired) == DRTS_PAIR_DISCONTINUITY);

    puts("PASS: disjoint/queued windows, actual 60 ms overlap, preserved contiguous next frame, rejected gap, whole-ms index, bounded queue");
}
