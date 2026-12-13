#ifndef DRTS_PAIRED_SAMPLE_WINDOW_H
#define DRTS_PAIRED_SAMPLE_WINDOW_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define DRTS_PAIR_FRAME_SAMPLES 160
#define DRTS_PAIR_SAMPLES_PER_MS 8
#define DRTS_PAIR_QUEUE_SAMPLES (8 * DRTS_PAIR_FRAME_SAMPLES)

enum drts_pair_direction {
    DRTS_PAIR_INBOUND,
    DRTS_PAIR_OUTBOUND,
};

enum drts_pair_result {
    DRTS_PAIR_WAIT,
    DRTS_PAIR_READY,
    DRTS_PAIR_DISCONTINUITY,
};

struct drts_pair_track {
    uint64_t first_sample;
    size_t sample_count;
    bool initialized;
    int16_t pcm[DRTS_PAIR_QUEUE_SAMPLES];
};

struct drts_sample_pairer {
    struct drts_pair_track tracks[2];
    uint64_t next_sample;
    bool started;
    bool invalidated;
};

struct drts_indexed_pair {
    uint64_t first_sample;
    int16_t inbound[DRTS_PAIR_FRAME_SAMPLES];
    int16_t outbound[DRTS_PAIR_FRAME_SAMPLES];
};

/* The producer supplies the start index of these actual samples on one PBX
 * media clock shared by both directions. Neither callback arrival time nor a
 * queue's latest feed time identifies the window being appended. */
static inline bool drts_pair_offer(
    struct drts_sample_pairer *pairer,
    enum drts_pair_direction direction,
    uint64_t first_sample,
    const int16_t *pcm,
    size_t sample_count)
{
    struct drts_pair_track *track;

    if (pairer->invalidated) {
        return false;
    }
    if (direction != DRTS_PAIR_INBOUND && direction != DRTS_PAIR_OUTBOUND) {
        pairer->invalidated = true;
        return false;
    }
    track = &pairer->tracks[direction];
    if (!pcm || !sample_count ||
        sample_count > DRTS_PAIR_QUEUE_SAMPLES - track->sample_count ||
        first_sample > UINT64_MAX - sample_count ||
        (track->initialized && first_sample != track->first_sample + track->sample_count)) {
        pairer->invalidated = true;
        return false;
    }
    if (!track->initialized) {
        track->first_sample = first_sample;
        track->initialized = true;
    }
    memcpy(track->pcm + track->sample_count, pcm, sample_count * sizeof(*pcm));
    track->sample_count += sample_count;
    return true;
}

static inline void drts_pair_discard_until(struct drts_pair_track *track, uint64_t first_sample)
{
    uint64_t distance;
    size_t discarded;

    if (first_sample <= track->first_sample) {
        return;
    }
    distance = first_sample - track->first_sample;
    discarded = distance < track->sample_count ? (size_t)distance : track->sample_count;
    track->first_sample += discarded;
    track->sample_count -= discarded;
    memmove(track->pcm, track->pcm + discarded, track->sample_count * sizeof(*track->pcm));
}

/* Start only where both PCM tracks are present, on a millisecond boundary
 * the UTC cursor can represent exactly. After the first output, every
 * subsequent window must begin at the same next index in both tracks. */
static inline enum drts_pair_result drts_pair_take(
    struct drts_sample_pairer *pairer,
    struct drts_indexed_pair *output)
{
    struct drts_pair_track *inbound = &pairer->tracks[DRTS_PAIR_INBOUND];
    struct drts_pair_track *outbound = &pairer->tracks[DRTS_PAIR_OUTBOUND];
    uint64_t first_sample = pairer->next_sample;

    if (pairer->invalidated) {
        return DRTS_PAIR_DISCONTINUITY;
    }
    if (!inbound->sample_count || !outbound->sample_count) {
        return DRTS_PAIR_WAIT;
    }
    if (!pairer->started) {
        uint64_t remainder;

        first_sample = inbound->first_sample > outbound->first_sample
            ? inbound->first_sample : outbound->first_sample;
        remainder = first_sample % DRTS_PAIR_SAMPLES_PER_MS;
        if (remainder) {
            uint64_t alignment = DRTS_PAIR_SAMPLES_PER_MS - remainder;

            if (first_sample > UINT64_MAX - alignment) {
                pairer->invalidated = true;
                return DRTS_PAIR_DISCONTINUITY;
            }
            first_sample += alignment;
        }
        drts_pair_discard_until(inbound, first_sample);
        drts_pair_discard_until(outbound, first_sample);
    }
    if (inbound->sample_count < DRTS_PAIR_FRAME_SAMPLES ||
        outbound->sample_count < DRTS_PAIR_FRAME_SAMPLES) {
        return DRTS_PAIR_WAIT;
    }
    if (inbound->first_sample != first_sample || outbound->first_sample != first_sample) {
        pairer->invalidated = true;
        return DRTS_PAIR_DISCONTINUITY;
    }

    output->first_sample = first_sample;
    memcpy(output->inbound, inbound->pcm, sizeof(output->inbound));
    memcpy(output->outbound, outbound->pcm, sizeof(output->outbound));
    pairer->started = true;
    pairer->next_sample = first_sample + DRTS_PAIR_FRAME_SAMPLES;
    drts_pair_discard_until(inbound, pairer->next_sample);
    drts_pair_discard_until(outbound, pairer->next_sample);
    return DRTS_PAIR_READY;
}

#endif
