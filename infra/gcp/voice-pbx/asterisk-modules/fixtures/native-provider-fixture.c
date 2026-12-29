#define _GNU_SOURCE 1
#include <assert.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include "asterisk/drts_carrier_write.h"
#include "paired-capture-timeline.h"
#include "sha256.h"

#define AST_MAX_UNIQUEID 152
#define AST_BRIDGE_FLAG_DRTS_PAIRED 2048
#define AST_FRFLAG_DRTS_PAIRED (1 << 3)
#define AST_FRAME_VOICE 2
#define ARRAY_LEN(a) (sizeof(a) / sizeof((a)[0]))
#define AST_OPTIONAL_API_NAME(x) x
#define CMP_MATCH 1
#define CMP_STOP 2
#define OBJ_SEARCH_KEY 1
#define OBJ_NOLOCK 2048
#define AST_MODULE_SELF 0
#define RAII_VAR(type,name,value,cleanup) type name=(value)
#define AST_RWLOCK_DEFINE_STATIC(name) static pthread_rwlock_t name=PTHREAD_RWLOCK_INITIALIZER
#define ast_rwlock_rdlock pthread_rwlock_rdlock
#define ast_rwlock_unlock pthread_rwlock_unlock
#define ast_mutex_t pthread_mutex_t
#define ast_cond_t pthread_cond_t
#define ast_cond_init pthread_cond_init
#define ast_mutex_init(m) pthread_mutex_init(m,NULL)
#define ast_cond_timedwait pthread_cond_timedwait
#define ast_cond_signal pthread_cond_signal
#define ast_cond_destroy pthread_cond_destroy

static _Thread_local pthread_barrier_t *queue_attempted;
static _Thread_local pthread_mutex_t *contended_queue;
static int fixture_queue_lock(pthread_mutex_t *lock) {
    if (queue_attempted && lock == contended_queue) {
        pthread_barrier_wait(queue_attempted);
    }
    return pthread_mutex_lock(lock);
}
#define ast_mutex_lock fixture_queue_lock
#define ast_mutex_trylock pthread_mutex_trylock
#define ast_mutex_unlock pthread_mutex_unlock
#define ast_mutex_destroy pthread_mutex_destroy
#define ast_copy_string(d,s,n) snprintf(d,n,"%s",s)
#define ast_test_flag(object,flag) ((object)->flags&(flag))
#define ast_clear_flag(object,flag) ((void)(object),(void)(flag))
#define AST_LIST_TRAVERSE(head,leg,entry) for(leg=(head)->first; leg; leg=leg->next)
#define AST_LIST_NEXT(item,field) ((item)->frame_list_next)
#define ast_bridge_lock(b) pthread_mutex_lock(&(b)->lock)
#define ast_bridge_unlock(b) pthread_mutex_unlock(&(b)->lock)

static const char *ast_config_AST_RECORDING_DIR;
struct ast_bridge;
struct ast_channel_tech{const char *type;};
struct ast_channel {const char *id; struct ast_bridge *bridge; struct ast_channel_tech tech; const char *grant; int hangup_flags;};
struct ast_bridge_channel {struct ast_channel *chan; struct ast_bridge_channel *next; int suspended;};
struct ast_bridge {const char *uniqueid; unsigned num_channels;
    struct {unsigned flags;} feature_flags; struct {const char *name;} *technology;
    struct {struct ast_bridge_channel *first;} channels; pthread_mutex_t lock;};
struct ast_frame {
    int frametype;
    int datalen;
    int samples;
    int mallocd;
    struct { unsigned flags; } flags_obj;
    struct { void *ptr; } data;
    struct ast_frame *frame_list_next;
};
struct drts_paired_voice_frame {
    int16_t outbound[DRTS_PAIRED_WINDOW_SAMPLES];
    int16_t inbound[DRTS_PAIRED_WINDOW_SAMPLES];
    struct drts_paired_clock_window window;
    char bridge_id[AST_MAX_UNIQUEID];
    char carrier_id[AST_MAX_UNIQUEID];
    char peer_id[AST_MAX_UNIQUEID];
};
enum {
    AST_SOFTHANGUP_DEV = 1 << 0, AST_SOFTHANGUP_ASYNCGOTO = 1 << 1,
    AST_SOFTHANGUP_SHUTDOWN = 1 << 2, AST_SOFTHANGUP_TIMEOUT = 1 << 3,
    AST_SOFTHANGUP_APPUNLOAD = 1 << 4, AST_SOFTHANGUP_EXPLICIT = 1 << 5,
    AST_SOFTHANGUP_HANGUP_EXEC = 1 << 7
};
static void ast_channel_lock(struct ast_channel *channel){(void)channel;}
static void ast_channel_unlock(struct ast_channel *channel){(void)channel;}
static int ast_channel_softhangup_internal_flag(struct ast_channel *channel){
    return channel->hangup_flags;
}
static const char *ast_channel_uniqueid(const struct ast_channel *c){return c->id;}
static const struct ast_channel_tech *ast_channel_tech(const struct ast_channel *c){return &c->tech;}
static struct ast_bridge *ast_channel_get_bridge(const struct ast_channel *c){return c->bridge;}
static int drts_take_paired_recording_grant(struct ast_channel *c,const char *id) {
    if (!c->grant || strcmp(c->grant,id)) return -1;
    c->grant=NULL;
    return 0;
}

#include "native-terminal-helpers.inc"

struct drts_capture;
struct ao2_container {struct drts_capture *entry;};
static pthread_mutex_t registry_access=PTHREAD_MUTEX_INITIALIZER;
static struct ao2_container registry;
static unsigned int ast_str_hash(const char *key){return (unsigned char)key[0];}
static void *ao2_bump(void *object){return object;}
static int ao2_ref(void *object,int adjustment){(void)object;(void)adjustment;return 0;}
static void *ao2_alloc(size_t size,void (*destroy)(void *)){(void)destroy;return calloc(1,size);}
#define ao2_lock(value) ((void)(value),pthread_mutex_lock(&registry_access))
#define ao2_unlock(value) ((void)(value),pthread_mutex_unlock(&registry_access))
#define ao2_cleanup(ptr) ((void)(ptr))
static int ao2_link_flags(struct ao2_container *value,void *object,int flags){
    if (!(flags & OBJ_NOLOCK)) pthread_mutex_lock(&registry_access);
    int result=!value->entry;
    if (result) value->entry=object;
    if (!(flags & OBJ_NOLOCK)) pthread_mutex_unlock(&registry_access);
    return result;
}
static void ao2_unlink(struct ao2_container *value,void *object){
    pthread_mutex_lock(&registry_access);
    assert(value->entry==object);
    value->entry=NULL;
    pthread_mutex_unlock(&registry_access);
}
static void *ao2_callback(struct ao2_container *value,int flags,int (*compare)(void *,void *,int),void *arg){
    if (!(flags & OBJ_NOLOCK)) pthread_mutex_lock(&registry_access);
    void *result=value->entry&&compare(value->entry,arg,flags)&CMP_MATCH?value->entry:NULL;
    if (!(flags & OBJ_NOLOCK)) pthread_mutex_unlock(&registry_access);
    return result;
}
static void *ao2_find(struct ao2_container *value,const void *arg,int flags);
static void ast_module_ref(int module){(void)module;}
static void ast_module_unref(int module){(void)module;}
static struct drts_capture *allocated;
static pthread_t writer;
static int ast_pthread_create_detached_background(pthread_t *out,const pthread_attr_t *attr,
        void *(*function)(void *),void *arg){
    allocated=arg;
    int result=pthread_create(out,attr,function,arg);
    writer=*out;
    return result;
}

static _Thread_local struct drts_carrier_write *drts_carrier_write_probe;
static void (*on_swap_restore)(void);
struct drts_carrier_write *ast_drts_carrier_write_swap(struct drts_carrier_write *write) {
    struct drts_carrier_write *previous = drts_carrier_write_probe;
    drts_carrier_write_probe = write;
    if (!write && on_swap_restore) {
        void (*fn)(void) = on_swap_restore;
        on_swap_restore = NULL;
        fn();
    }
    return previous;
}
struct drts_carrier_write *ast_drts_carrier_write_current(void) {
    return drts_carrier_write_probe;
}

enum mock_write_behavior {
    MOCK_WRITE_OK = 0,
    MOCK_WRITE_TECH_FAIL_ADDS_DEV = 1,
    MOCK_WRITE_OBS0_OK = 2,
    MOCK_WRITE_UNMATCHED = 3,
    MOCK_WRITE_SENDTO_FAIL = 4,
    MOCK_WRITE_SEND_FAIL_AND_OBS1 = 5,
};
static enum mock_write_behavior mock_write_mode = MOCK_WRITE_OK;
static uint16_t mock_write_seq;
static uint32_t mock_write_ts;

/* Faithful model of upstream Asterisk 22.12.0 main/channel.c:5236 & 5541-5543. */
static int ast_write_stream(struct ast_channel *chan, int stream_num, struct ast_frame *fr) {
    (void)stream_num;
    (void)fr;
    if (chan->hangup_flags != 0) {
        struct drts_carrier_write *paired_write = drts_carrier_write_probe;
        if (paired_write && !strcmp(paired_write->carrier_id, ast_channel_uniqueid(chan))) {
            paired_write->skipped_before_write = 1;
            paired_write->skipped_hangup_flags = chan->hangup_flags;
        }
        return -1;
    }
    if (mock_write_mode == MOCK_WRITE_TECH_FAIL_ADDS_DEV) {
        chan->hangup_flags |= AST_SOFTHANGUP_DEV;
        return -1;
    }
    if (mock_write_mode == MOCK_WRITE_OBS0_OK) {
        return 0;
    }
    if (mock_write_mode == MOCK_WRITE_SENDTO_FAIL) {
        if (drts_carrier_write_probe) {
            drts_carrier_write_probe->failed_writes = 1;
        }
        return 0;
    }
    if (mock_write_mode == MOCK_WRITE_SEND_FAIL_AND_OBS1) {
        if (drts_carrier_write_probe) {
            drts_carrier_write_probe->failed_writes = 1;
            drts_carrier_write_probe->observations = 1;
            drts_carrier_write_probe->matched = 0;
            drts_carrier_write_probe->sequence = mock_write_seq;
            drts_carrier_write_probe->timestamp = mock_write_ts;
        }
        return 0;
    }
    if (drts_carrier_write_probe) {
        drts_carrier_write_probe->observations = 1;
        drts_carrier_write_probe->matched = (mock_write_mode != MOCK_WRITE_UNMATCHED);
        drts_carrier_write_probe->sequence = mock_write_seq;
        drts_carrier_write_probe->timestamp = mock_write_ts;
    }
    return 0;
}

#include "native-provider-body.inc"
#include "native-bridge-write-body.inc"
#include "native-softmix-unpaired-body.inc"

static void *ao2_find(struct ao2_container *value,const void *arg,int flags){
    return ao2_callback(value,flags,capture_bridge_cmp,(void *)arg);
}
static struct drts_paired_clock_window window(unsigned index) {
    return (struct drts_paired_clock_window) {
        .first_sample=160*index, .utc_epoch={1700000000,960000},
        .utc_start={1700000000+(960000+20000*index)/1000000,(960000+20000*index)%1000000},
        .expirations=1,
    };
}
static void fill_voice_frame(struct drts_paired_voice_frame *payload, struct ast_frame *fr,
    const struct ast_bridge *bridge, const struct ast_channel *chan, const struct ast_channel *peer,
    unsigned slot) {
    memset(payload, 0, sizeof(*payload));
    payload->window = window(slot);
    for (unsigned i = 0; i < DRTS_PAIRED_WINDOW_SAMPLES; i++) {
        payload->inbound[i] = (int16_t)(1000 * slot + i);
        payload->outbound[i] = (int16_t)-(1000 * slot + i);
    }
    snprintf(payload->bridge_id, sizeof(payload->bridge_id), "%s", bridge->uniqueid);
    snprintf(payload->carrier_id, sizeof(payload->carrier_id), "%s", chan->id);
    snprintf(payload->peer_id, sizeof(payload->peer_id), "%s", peer->id);
    memset(fr, 0, sizeof(*fr));
    fr->frametype = AST_FRAME_VOICE;
    fr->datalen = (int)sizeof(*payload);
    fr->samples = DRTS_PAIRED_WINDOW_SAMPLES;
    fr->data.ptr = payload;
}
static void wait_for_committed(struct ast_channel *chan,char *out,size_t len,unsigned samples) {
    char needle[60];
    snprintf(needle,sizeof(needle),"\"committedSamples\":%u",samples);
    for (unsigned retry=0;retry<200;retry++){
        if (!recording_read(chan,NULL,NULL,out,len) && strstr(out,needle)) return;
        usleep(5000);
    }
    assert(!"bounded native writer did not commit the expected samples");
}

struct next_slot {
    pthread_barrier_t attempted;
    pthread_mutex_t *lock;
    const char *bridge, *carrier, *peer;
    const struct drts_paired_clock_window *window;
    const int16_t *inbound, *outbound;
};
static void *send_contended_slot(void *arg) {
    struct next_slot *slot = arg;
    queue_attempted = &slot->attempted;
    contended_queue = slot->lock;
    ast_drts_paired_recording_written_slot(slot->bridge, slot->carrier, slot->peer,
        slot->window, slot->inbound, slot->outbound, 42, 320);
    return NULL;
}

static struct ast_bridge *g_preempt_bridge;
static struct ast_bridge_channel *g_preempt_peer_bc;
static struct ast_channel *g_preempt_carrier;
static struct drts_paired_clock_window g_preempt_w4;
static void preempt_softmix_carrier_missing(void) {
    struct ast_bridge_channel *contributors[2] = { g_preempt_peer_bc, NULL };
    g_preempt_carrier->hangup_flags = AST_SOFTHANGUP_DEV;
    softmix_handle_unpaired_window(g_preempt_bridge, 1, contributors, 1, &g_preempt_w4);
}

int main(int argc,char **argv){
    assert(argc==3);
    const char *id="00000000-0000-0000-0000-000000000001";
    const char *mode=argv[2];
    ast_config_AST_RECORDING_DIR=argv[1];
    captures=&registry;
    typeof(((struct ast_bridge *)NULL)->technology) unused=NULL;
    (void)unused;
    struct {const char *name;} softmix={"softmix"};
    struct ast_bridge bridge={
        .uniqueid="paired-scope",.num_channels=2,.feature_flags={AST_BRIDGE_FLAG_DRTS_PAIRED},
        .technology=(void *)&softmix,.lock=PTHREAD_MUTEX_INITIALIZER,
    };
    struct ast_channel chan={"pbx.1700000000.1",&bridge,{"PJSIP"},NULL,0}, peer={"exact-peer",&bridge,{"WebSocket"},NULL,0};
    struct ast_bridge_channel outside={&peer,NULL,0}, inside={&chan,&outside,0};
    bridge.channels.first=&inside;

    if (!strcmp(mode,"revoked-grant")) {
        /* Valid grant was issued and then revoked (cleared) before arming. */
        chan.grant=id;
        chan.grant=NULL;
        assert(recording_write(&chan,NULL,NULL,id)==-1);
        assert(!registry.entry);
        return 0;
    }

    assert(recording_write(&chan,NULL,NULL,id)==-1);
    chan.grant=id;
    peer.tech.type="PJSIP";
    assert(recording_write(&chan,NULL,NULL,id)==-1 && chan.grant==id);
    peer.tech.type="WebSocket";
    assert(!recording_write(&chan,NULL,NULL,id) && !chan.grant);
    assert(!recording_write(&chan,NULL,NULL,id)); /* Idempotent same exact capture. */
    assert(!ast_drts_paired_recording_is_armed("wrong-bridge",chan.id,peer.id,NULL));
    assert(!ast_drts_paired_recording_is_armed(bridge.uniqueid,chan.id,"wrong-peer",NULL));
    assert(ast_drts_paired_recording_is_armed(bridge.uniqueid,chan.id,peer.id,NULL));
    char live[1024], path[PATH_MAX];
    int16_t in[160],out[160];
    bool first_window_mode =
        !strcmp(mode, "first-window-obs0-then-ok") ||
        !strcmp(mode, "first-window-sendto-fail-then-ok") ||
        !strcmp(mode, "first-window-unmatched-then-ok") ||
        !strcmp(mode, "first-window-partial-send-fail-then-ok") ||
        !strcmp(mode, "first-window-tech-fail-adds-dev") ||
        !strcmp(mode, "first-window-async-goto-then-ok") ||
        !strcmp(mode, "mid-window-obs0-then-ok") ||
        !strcmp(mode, "mid-window-unmatched-then-ok") ||
        !strcmp(mode, "three-windows-ok") ||
        !strcmp(mode, "leading-unpaired-then-two-ok");
    bool zero_mode = !strcmp(mode, "hangup-zero-samples") || first_window_mode;
    if (!zero_mode) {
        for (unsigned slot=1;slot<=2;slot++){
            struct drts_paired_clock_window w=window(slot);
            for (unsigned i=0;i<160;i++){
                in[i]=1000*slot+i;
                out[i]=-in[i];
            }

            if (slot == 2 && !strcmp(mode, "contention")) {
                struct next_slot next = { .lock = &allocated->slot_lock,
                    .bridge = bridge.uniqueid, .carrier = chan.id, .peer = peer.id,
                    .window = &w, .inbound = in, .outbound = out };
                pthread_t producer;
                assert(!pthread_barrier_init(&next.attempted, NULL, 2));
                assert(!pthread_mutex_lock(next.lock));
                assert(!allocated->pending && !atomic_load(&allocated->failed));
                assert(!pthread_create(&producer, NULL, send_contended_slot, &next));
                pthread_barrier_wait(&next.attempted);
                assert(!pthread_mutex_unlock(next.lock));
                assert(!pthread_join(producer, NULL));
                assert(!pthread_barrier_destroy(&next.attempted));
                assert(!atomic_load(&allocated->failed));
            } else {
                ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w,in,out,40+slot,160*slot);
            }
            wait_for_committed(&chan,live,sizeof(live),160*slot);
            if (slot==1){
                snprintf(path,sizeof(path),"%s/live.json",argv[1]);
                FILE *f=fopen(path,"wx");
                assert(f && fputs(live,f)!=EOF && !fclose(f));
            }
        }
    }
    if (!strcmp(mode,"third-leg")) {
        bridge.num_channels = 3;
        struct drts_paired_clock_window lost = window(3);
        softmix_handle_unpaired_window(&bridge, 0, NULL, 0, &lost);
    }
    if (!strcmp(mode,"gap-mid-call")) {
        struct drts_paired_clock_window skipped = window(4);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&skipped,in,out,43,640);
    }
    if (!strcmp(mode,"seq-jump")) {
        struct drts_paired_clock_window nextw = window(3);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&nextw,in,out,99,480);
    }
    if (!strcmp(mode,"ts-jump")) {
        struct drts_paired_clock_window nextw = window(3);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&nextw,in,out,43,999);
    }
    if (!strcmp(mode,"wrong-leg-slot")) {
        struct drts_paired_clock_window nextw = window(3);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,"other-peer",&nextw,in,out,43,480);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,NULL,NULL,&nextw,NULL,NULL,0,0);
    }

    struct drts_paired_voice_frame payload;
    struct ast_frame fr;
    struct drts_paired_clock_window w3 = window(3), w4 = window(4), missed_w4, missed_w5;
    struct drts_paired_clock clk = { .fd = -1, .utc_epoch = w3.utc_epoch, .elapsed_windows = 3 };
    assert(drts_paired_clock_advance(&clk, 2, &missed_w4) == 0);
    assert(missed_w4.first_sample == 640 && missed_w4.expirations == 2);
    clk = (struct drts_paired_clock){ .fd = -1, .utc_epoch = w3.utc_epoch, .elapsed_windows = 4 };
    assert(drts_paired_clock_advance(&clk, 2, &missed_w5) == 0);
    assert(missed_w5.first_sample == 800 && missed_w5.expirations == 2);
    struct ast_channel third = {"third-leg",&bridge,{"WebSocket"},NULL,0};
    struct ast_bridge_channel third_bc = {&third,NULL,0};
    fill_voice_frame(&payload, &fr, &bridge, &chan, &peer, 3);

    /* Sample end for slots 1..2 (first_utc=1700000000.980000 + 320 samples / 8 = 40 ms) is 1700000001.020000. */
    struct timeval ended={1700000001,25000};
    if (!strcmp(mode,"end-at-sample-end")) ended=(struct timeval){1700000001,20000};
    if (!strcmp(mode,"end-plus-1ms")) ended=(struct timeval){1700000001,21000};
    if (!strcmp(mode,"end-plus-5ms")) ended=(struct timeval){1700000001,25000};
    if (!strcmp(mode,"end-plus-10ms")) ended=(struct timeval){1700000001,30000};
    if (!strcmp(mode,"end-plus-19ms")) ended=(struct timeval){1700000001,39000};
    if (!strcmp(mode,"end-plus-20ms")) ended=(struct timeval){1700000001,40000};
    if (!strcmp(mode,"end-before-1us")) ended=(struct timeval){1700000001,19999};
    if (!strcmp(mode,"end-before-1ms")) ended=(struct timeval){1700000001,19000};

    chan.hangup_flags = AST_SOFTHANGUP_DEV;
    if (!strcmp(mode,"later-stasis")) chan.hangup_flags = 0;
    if (!strcmp(mode,"async-goto")) chan.hangup_flags = AST_SOFTHANGUP_ASYNCGOTO;
    if (!strcmp(mode,"timeout")) chan.hangup_flags = AST_SOFTHANGUP_TIMEOUT;

    if (!strcmp(mode,"write-fail-adds-dev") || !strcmp(mode,"live-write-fail")) {
        /* Finding 1: flags=0 entering ast_write_stream; tech_write=-1 adds DEV. */
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_TECH_FAIL_ADDS_DEV;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(chan.hangup_flags == AST_SOFTHANGUP_DEV);
        assert(!atomic_load(&allocated->departed));
        assert(atomic_load(&allocated->failed));
    }
    if (!strcmp(mode,"async-goto-write-fail")) {
        chan.hangup_flags = AST_SOFTHANGUP_ASYNCGOTO;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"timeout-write-fail")) {
        chan.hangup_flags = AST_SOFTHANGUP_TIMEOUT;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"write-fail-obs0")) {
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OBS0_OK;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"write-fail-unmatched")) {
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_UNMATCHED;
        mock_write_seq = 43;
        mock_write_ts = 480;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"hangup-write-fail-dev") || !strcmp(mode,"hangup-write-fail-explicit")) {
        /* Genuine BYE/DELETE: terminal hangup flag ALREADY set before ast_write_stream. */
        chan.hangup_flags = !strcmp(mode,"hangup-write-fail-explicit")
            ? AST_SOFTHANGUP_EXPLICIT : AST_SOFTHANGUP_DEV;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(!atomic_load(&allocated->departed));
        assert(!atomic_load(&allocated->failed));
        /* Subsequent empty softmix tick at w3/w4 before softmix_bridge_leave must be ignored. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w3);
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w4);
        /* Re-arming a closing capture must fail. */
        assert(recording_write(&chan, NULL, NULL, id) == -1);
        /* A later window >= closing_sample must not be accepted as armed. */
        assert(!ast_drts_paired_recording_is_armed(bridge.uniqueid, chan.id, peer.id, &w3));
    }
    if (!strcmp(mode,"softmix-close-before-tail-written")) {
        /* Finding 2 ordering A: W3 succeeds, W4 softmix missing-carrier runs between swap(prev) and written_slot. */
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OK;
        mock_write_seq = 43;
        mock_write_ts = 480;
        g_preempt_bridge = &bridge;
        g_preempt_peer_bc = &outside;
        g_preempt_carrier = &chan;
        g_preempt_w4 = w4;
        on_swap_restore = preempt_softmix_carrier_missing;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(!atomic_load(&allocated->departed));
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-close-after-tail-written")) {
        /* Finding 2 ordering B: W3 finishes written_slot, then W4 softmix missing-carrier runs. */
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OK;
        mock_write_seq = 43;
        mock_write_ts = 480;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w4);
        assert(!atomic_load(&allocated->departed));
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-close-before-tail-write-fail")) {
        /* Real write failure on W3 must NOT be masked by W4 softmix closing preempt. */
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_TECH_FAIL_ADDS_DEV;
        g_preempt_bridge = &bridge;
        g_preempt_peer_bc = &outside;
        g_preempt_carrier = &chan;
        g_preempt_w4 = w4;
        on_swap_restore = preempt_softmix_carrier_missing;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-close-before-tail-obs0")) {
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OBS0_OK;
        g_preempt_bridge = &bridge;
        g_preempt_peer_bc = &outside;
        g_preempt_carrier = &chan;
        g_preempt_w4 = w4;
        on_swap_restore = preempt_softmix_carrier_missing;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-close-before-tail-seq-jump")) {
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OK;
        mock_write_seq = 99;
        mock_write_ts = 480;
        g_preempt_bridge = &bridge;
        g_preempt_peer_bc = &outside;
        g_preempt_carrier = &chan;
        g_preempt_w4 = w4;
        on_swap_restore = preempt_softmix_carrier_missing;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-peer-missing-with-carrier-dev")) {
        /* Carrier contributed to W3, peer did not, yet carrier has DEV: must NOT close/mask gap. */
        struct ast_bridge_channel *contributors[2] = { &inside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w3);
        assert(atomic_load(&allocated->failed));
    }
    if (!strcmp(mode,"softmix-both-hangup")) {
        /* Both legs missing with terminal hangup: peer invalidates capture. */
        peer.hangup_flags = AST_SOFTHANGUP_DEV;
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, NULL, 0, &w3);
        assert(atomic_load(&allocated->failed));
    }
    if (!strcmp(mode,"softmix-close-no-depart")) {
        /* closing_window alone without real leg_departed must NOT satisfy StasisEnd. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w3);
        assert(!atomic_load(&allocated->departed));
    }
    if (!strcmp(mode,"missed-window-before-softmix-close")) {
        /* Codex round-2 Finding 1a: W4 (first_sample=640, expirations=2) misses W3. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &missed_w4);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"missed-window-before-write-skip")) {
        /* Codex round-2 Finding 1b: W4 (first_sample=640, expirations=2) skipped on DEV. */
        payload.window = missed_w4;
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"missed-window-write-ok-control")) {
        /* Codex round-2 Finding 1b control: W4 write ok with flags=0, then DEV. */
        payload.window = missed_w4;
        chan.hangup_flags = 0;
        mock_write_mode = MOCK_WRITE_OK;
        mock_write_seq = 43;
        mock_write_ts = 480;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"unresolved-gap-before-depart")) {
        /* W4 (expirations=1) sets closing_sample=640, W3 never resolves before depart. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w4);
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"third-leg-before-write-skip")) {
        /* Codex round-2 Finding 2 (B->A). */
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        outside.next = &third_bc;
        bridge.num_channels = 3;
        softmix_handle_unpaired_window(&bridge, 0, NULL, 0, &w4);
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"third-leg-after-write-skip")) {
        /* Codex round-2 Finding 2 (A->B). */
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        outside.next = &third_bc;
        bridge.num_channels = 3;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        softmix_handle_unpaired_window(&bridge, 0, NULL, 0, &w4);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"third-leg-after-softmix-close")) {
        /* Codex round-2 Finding 2 variant: 2-leg W3 closing then 3rd leg on W4. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w3);
        assert(!atomic_load(&allocated->failed));
        outside.next = &third_bc;
        bridge.num_channels = 3;
        softmix_handle_unpaired_window(&bridge, 0, NULL, 0, &w4);
        assert(atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"softmix-close-then-inflight-skip")) {
        /* Positive control: W4 (expirations=1) closes at 640, then W3 pre-write DEV skip lowers closing_sample to 480. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w4);
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"two-leg-control-after-write-skip")) {
        /* Finding 2 two-leg positive control. */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &w4);
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }
    if (!strcmp(mode,"post-close-missed-window")) {
        /* Positive control: W3 pre-write DEV skip closes at 480, then W5 (expirations=2, missed_start=640 >= 480). */
        struct ast_bridge_channel *contributors[2] = { &outside, NULL };
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        bridge_channel_write_paired_voice(&chan, 0, &fr);
        softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &missed_w5);
        assert(!atomic_load(&allocated->failed));
        ended = (struct timeval){1700000001, 65000};
    }

    if (first_window_mode) {
        struct drts_paired_voice_frame wf;
        struct ast_frame wfr;
        struct drts_paired_clock_window w4_skip = window(4);
        for (unsigned slot = 1; slot <= 3; slot++) {
            fill_voice_frame(&wf, &wfr, &bridge, &chan, &peer, slot);
            chan.hangup_flags = 0;
            mock_write_mode = MOCK_WRITE_OK;
            mock_write_seq = (uint16_t)(40 + slot);
            mock_write_ts = 160 * slot;
            if (slot == 1 && !strcmp(mode, "leading-unpaired-then-two-ok")) {
                struct ast_bridge_channel *contributors[2] = { &outside, NULL };
                softmix_handle_unpaired_window(&bridge, 1, contributors, 1, &wf.window);
                assert(!atomic_load(&allocated->failed));
                continue;
            }
            if (slot == 1 && !strcmp(mode, "first-window-obs0-then-ok")) {
                mock_write_mode = MOCK_WRITE_OBS0_OK;
            } else if (slot == 1 && !strcmp(mode, "first-window-sendto-fail-then-ok")) {
                mock_write_mode = MOCK_WRITE_SENDTO_FAIL;
            } else if (slot == 1 && !strcmp(mode, "first-window-unmatched-then-ok")) {
                mock_write_mode = MOCK_WRITE_UNMATCHED;
            } else if (slot == 1 && !strcmp(mode, "first-window-partial-send-fail-then-ok")) {
                mock_write_mode = MOCK_WRITE_SEND_FAIL_AND_OBS1;
            } else if (slot == 1 && !strcmp(mode, "first-window-tech-fail-adds-dev")) {
                mock_write_mode = MOCK_WRITE_TECH_FAIL_ADDS_DEV;
            } else if (slot == 1 && !strcmp(mode, "first-window-async-goto-then-ok")) {
                chan.hangup_flags = AST_SOFTHANGUP_ASYNCGOTO;
            } else if (slot == 2 && !strcmp(mode, "mid-window-obs0-then-ok")) {
                mock_write_mode = MOCK_WRITE_OBS0_OK;
            } else if (slot == 2 && !strcmp(mode, "mid-window-unmatched-then-ok")) {
                mock_write_mode = MOCK_WRITE_UNMATCHED;
            }
            bridge_channel_write_paired_voice(&chan, 0, &wfr);
            if (slot == 1 && !strcmp(mode, "first-window-tech-fail-adds-dev")) {
                assert(chan.hangup_flags == AST_SOFTHANGUP_DEV);
                assert(!atomic_load(&allocated->departed));
                assert(atomic_load(&allocated->failed));
                break;
            }
            if (slot == 1 && (!strcmp(mode, "first-window-obs0-then-ok") ||
                    !strcmp(mode, "first-window-sendto-fail-then-ok") ||
                    !strcmp(mode, "first-window-unmatched-then-ok") ||
                    !strcmp(mode, "first-window-partial-send-fail-then-ok") ||
                    !strcmp(mode, "first-window-async-goto-then-ok"))) {
                assert(atomic_load(&allocated->failed));
            }
            if (slot == 2 && (!strcmp(mode, "mid-window-obs0-then-ok") ||
                    !strcmp(mode, "mid-window-unmatched-then-ok"))) {
                assert(atomic_load(&allocated->failed));
            }
        }
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
        if (!strcmp(mode, "three-windows-ok") || !strcmp(mode, "leading-unpaired-then-two-ok")) {
            fill_voice_frame(&wf, &wfr, &bridge, &chan, &peer, 4);
            wf.window = w4_skip;
            bridge_channel_write_paired_voice(&chan, 0, &wfr);
            assert(!atomic_load(&allocated->failed));
        }
        ended = (struct timeval){1700000001, 65000};
    }

    if (!strcmp(mode,"peer-first")) ast_drts_paired_recording_leg_departed(bridge.uniqueid,&peer);
    if (strcmp(mode,"early-stasis") && strcmp(mode,"softmix-close-no-depart")) {
        ast_drts_paired_recording_leg_departed(bridge.uniqueid,&chan);
    }
    if (!strcmp(mode,"write-after-depart")) {
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w3,in,out,43,480);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,NULL,NULL,&w3,NULL,NULL,0,0);
    }
    if (!strcmp(mode,"continued-stasis")) chan.hangup_flags = AST_SOFTHANGUP_ASYNCGOTO;
    if (!strcmp(mode,"later-stasis")) chan.hangup_flags = AST_SOFTHANGUP_DEV;
    if (!strcmp(mode,"later-stasis") || !strcmp(mode,"late-real-hangup")) ended.tv_sec += 10;
    ast_drts_paired_recording_stasis_end(&chan,&ended);
    assert(!pthread_join(writer,NULL));
    assert(!registry.entry);
    bool expect_publish = !strcmp(mode,"normal") || !strcmp(mode,"late-real-hangup") ||
        !strcmp(mode,"contention") || !strcmp(mode,"end-at-sample-end") ||
        !strcmp(mode,"end-plus-1ms") || !strcmp(mode,"end-plus-5ms") ||
        !strcmp(mode,"end-plus-10ms") || !strcmp(mode,"end-plus-19ms") ||
        !strcmp(mode,"end-plus-20ms") || !strcmp(mode,"hangup-write-fail-dev") ||
        !strcmp(mode,"hangup-write-fail-explicit") || !strcmp(mode,"write-after-depart") ||
        !strcmp(mode,"softmix-close-before-tail-written") ||
        !strcmp(mode,"softmix-close-after-tail-written") ||
        !strcmp(mode,"softmix-close-then-inflight-skip") ||
        !strcmp(mode,"two-leg-control-after-write-skip") ||
        !strcmp(mode,"post-close-missed-window") ||
        !strcmp(mode,"three-windows-ok") ||
        !strcmp(mode,"leading-unpaired-then-two-ok");
    assert(allocated->published==expect_publish);
    capture_destroy(allocated);
    free(allocated);
}
