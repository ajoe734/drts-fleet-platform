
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
#include "paired-capture-timeline.h"
#include "sha256.h"

#define AST_MAX_UNIQUEID 152
#define AST_BRIDGE_FLAG_DRTS_PAIRED 2048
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
#define AST_LIST_TRAVERSE(head,leg,entry) for(leg=(head)->first; leg; leg=leg->next)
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
#include "native-provider-body.inc"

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
    assert(recording_write(&chan,NULL,NULL,id)==-1);
    chan.grant=id;
    peer.tech.type="PJSIP";
    assert(recording_write(&chan,NULL,NULL,id)==-1 && chan.grant==id);
    peer.tech.type="WebSocket";
    assert(!recording_write(&chan,NULL,NULL,id) && !chan.grant);
    assert(!recording_write(&chan,NULL,NULL,id)); /* Idempotent same exact capture. */
    assert(!ast_drts_paired_recording_is_armed("wrong-bridge",chan.id,peer.id));
    assert(!ast_drts_paired_recording_is_armed(bridge.uniqueid,chan.id,"wrong-peer"));
    assert(ast_drts_paired_recording_is_armed(bridge.uniqueid,chan.id,peer.id));
    char live[1024], path[PATH_MAX];
    int16_t in[160],out[160];
    bool zero_mode = !strcmp(mode, "hangup-zero-samples");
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
        // The softmix patch reports a missing pair once the bridge has
        // three channels, rather than submitting a third leg as evidence.
        bridge.num_channels = 3;
        struct drts_paired_clock_window lost = window(3);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,NULL,NULL,&lost,NULL,NULL,0,0);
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
        /* Wrong peer on the same bridge must be ignored (and if carrier later leaves after gap it fails). */
        ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,"other-peer",&nextw,in,out,43,480);
        ast_drts_paired_recording_written_slot(bridge.uniqueid,NULL,NULL,&nextw,NULL,NULL,0,0);
    }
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
    if (!strcmp(mode,"live-write-fail")) {
        chan.hangup_flags = 0;
        struct drts_paired_clock_window w3 = window(3);
        if (!terminal_hangup(&chan)) {
            ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w3,NULL,NULL,0,0);
        }
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"async-goto-write-fail")) {
        chan.hangup_flags = AST_SOFTHANGUP_ASYNCGOTO;
        struct drts_paired_clock_window w3 = window(3);
        if (!terminal_hangup(&chan)) {
            ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w3,NULL,NULL,0,0);
        }
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"timeout-write-fail")) {
        chan.hangup_flags = AST_SOFTHANGUP_TIMEOUT;
        struct drts_paired_clock_window w3 = window(3);
        if (!terminal_hangup(&chan)) {
            ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w3,NULL,NULL,0,0);
        }
        chan.hangup_flags = AST_SOFTHANGUP_DEV;
    }
    if (!strcmp(mode,"hangup-write-fail-dev") || !strcmp(mode,"hangup-write-fail-explicit")) {
        chan.hangup_flags = !strcmp(mode,"hangup-write-fail-explicit")
            ? AST_SOFTHANGUP_EXPLICIT : AST_SOFTHANGUP_DEV;
        struct drts_paired_clock_window w3 = window(3);
        /* Match bridge_channel_write_paired_voice: result < 0, observations == 0, terminal hangup -> leg_departed. */
        if (terminal_hangup(&chan)) {
            ast_drts_paired_recording_leg_departed(bridge.uniqueid,&chan);
        } else {
            ast_drts_paired_recording_written_slot(bridge.uniqueid,chan.id,peer.id,&w3,NULL,NULL,0,0);
        }
        /* Subsequent empty softmix tick before softmix_bridge_leave must be ignored. */
        ast_drts_paired_recording_written_slot(bridge.uniqueid,NULL,NULL,&w3,NULL,NULL,0,0);
    }
    if (!strcmp(mode,"peer-first")) ast_drts_paired_recording_leg_departed(bridge.uniqueid,&peer);
    if (strcmp(mode,"early-stasis")) ast_drts_paired_recording_leg_departed(bridge.uniqueid,&chan);
    if (!strcmp(mode,"write-after-depart")) {
        struct drts_paired_clock_window w3 = window(3);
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
        !strcmp(mode,"hangup-write-fail-explicit") || !strcmp(mode,"write-after-depart");
    assert(allocated->published==expect_publish);
    capture_destroy(allocated);
    free(allocated);
}
