#ifndef DRTS_PAIRED_RECORDING_GRANT_H
#define DRTS_PAIRED_RECORDING_GRANT_H

#include "asterisk/channel.h"
#include "asterisk/chanvars.h"

#define DRTS_RECORDING_GRANT_VAR "DRTS_RECORDING_CONSENT"

/* The authenticated ARI worker sets this marker after redeeming the API's
 * recording grant. Inspect only the exact carrier's non-inherited local
 * variable. The generic getter would also search global variables. */
static inline int drts_take_paired_recording_grant(struct ast_channel *channel, const char *capture_id)
{
	struct ast_var_t *variable;
	int result = -1;

	if (!channel || !capture_id) {
		return -1;
	}
	ast_channel_lock(channel);
	AST_LIST_TRAVERSE_SAFE_BEGIN(ast_channel_varshead(channel), variable, entries) {
		if (!strcmp(ast_var_full_name(variable), DRTS_RECORDING_GRANT_VAR)) {
			if (!strcmp(ast_var_value(variable), capture_id)) {
				AST_LIST_REMOVE_CURRENT(entries);
				ast_var_delete(variable);
				result = 0;
			}
			break;
		}
	}
	AST_LIST_TRAVERSE_SAFE_END;
	ast_channel_unlock(channel);
	return result;
}

#endif
