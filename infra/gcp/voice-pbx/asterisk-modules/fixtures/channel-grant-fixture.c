
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define DRTS_RECORDING_GRANT_VAR "DRTS_RECORDING_CONSENT"
struct ast_var_t {const char *key; const char *value; struct ast_var_t *next; };
struct ast_channel { struct ast_var_t *first; int is_locked; };
#define AST_LIST_TRAVERSE_SAFE_BEGIN(head,var,link) \
  do { struct ast_var_t **position=(head); while (((var)=*position)!=NULL) {
#define AST_LIST_REMOVE_CURRENT(link) (*position=(*position)->next)
#define AST_LIST_TRAVERSE_SAFE_END position=&(*position)->next; } } while (0)
static void ast_channel_lock(struct ast_channel *channel) { assert(!channel->is_locked); channel->is_locked=1; }
static void ast_channel_unlock(struct ast_channel *channel) { assert(channel->is_locked); channel->is_locked=0; }
static struct ast_var_t **ast_channel_varshead(struct ast_channel *channel) {
    assert(channel->is_locked); return &channel->first;
}
static const char *ast_var_full_name(const struct ast_var_t *v) { return v->key; }
static const char *ast_var_value(const struct ast_var_t *v) { return v->value; }
static void ast_var_delete(struct ast_var_t *v) { assert(v); }

#include "native-grant-body.inc"

int main(void) {
    const char *id="00000000-0000-0000-0000-000000000001";
    struct ast_var_t local={"DRTS_RECORDING_CONSENT",id,NULL};
    struct ast_var_t inherit={"__DRTS_RECORDING_CONSENT",id,&local};
    struct ast_channel carrier={ .first=&inherit }, foreign={0};
    assert(drts_take_paired_recording_grant(&foreign,id)==-1);
    assert(drts_take_paired_recording_grant(&carrier,"wrong")==-1);
    assert(inherit.next==&local);
    assert(!drts_take_paired_recording_grant(&carrier,id));
    assert(carrier.first==&inherit && !inherit.next);
    assert(drts_take_paired_recording_grant(&carrier,id)==-1);
    assert(drts_take_paired_recording_grant(NULL,id)==-1 && !carrier.is_locked);
    puts("only the named local carrier and exact capture grant is usable, once; inherited and wrong-leg/ID markers refused");
}
