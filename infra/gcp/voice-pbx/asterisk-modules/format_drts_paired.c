/*
 * format_drts_paired -- registers the ".drtsp" (paired interleaved PCM)
 * and ".cursor" (sidecar cursor JSON) file extensions with Asterisk's own
 * format registry, purely so the existing, already-authenticated ARI
 * route `GET /recordings/stored/{name}/file` (res/ari/resource_recordings.c)
 * can locate and serve files func_drts_paired_recording.c writes directly
 * via stdio -- this module's own .write()/.rewrite() are never used by
 * that writer; they exist only to satisfy ast_format_def's required
 * vtable shape for format registration and read-path lookups.
 *
 * VERIFICATION BOUNDARY: syntax-checked (gcc -fsyntax-only) against the
 * real, pinned Asterisk 22.6.0 headers using this task's own offline
 * native-validation harness
 * (.local/supervisor-monitor-20261202/1821-asterisk-22.6.0-native-validation);
 * not linked into a shared object or loaded into a running Asterisk (this
 * VM must not start Asterisk or a real call -- see AGENTS.md). The actual
 * byte-level content these two extensions carry (interleaved
 * stereo PCM; a small UTF-8 JSON cursor document) is deliberately NOT
 * Asterisk's native "slin" layout (which is mono) -- see this module's own
 * open()/read(), which treat the file as an opaque byte stream and never
 * attempt to interpret it as playable audio. A real build must confirm
 * Asterisk's stored-recording download path only needs ast_format_def
 * registration + open/read/seek/tell/trunc to serve arbitrary bytes this
 * way, and adjust if the pinned 22.6.0 ARI implementation requires more.
 */

#include "asterisk.h"

#include "asterisk/module.h"
#include "asterisk/format_cache.h"
#include "asterisk/mod_format.h"
#include "asterisk/frame.h"

#include <stdio.h>

#define DRTS_PAIRED_PCM_EXTS "drtsp"
#define DRTS_PAIRED_CURSOR_EXTS "cursor"

static int drts_format_open(struct ast_filestream *s)
{
	/* Opaque byte container: nothing to validate at open time (no header,
	 * unlike the pilot's "wav" format -- see asterisk-wav.ts's own
	 * header-check for the contrast). */
	(void) s;
	return 0;
}

static int drts_format_rewrite(struct ast_filestream *s, const char *comment)
{
	(void) s;
	(void) comment;
	return 0;
}

static struct ast_frame *drts_format_read(struct ast_filestream *s, int *whennext)
{
	/*
	 * Only the raw byte stream matters for this module's purpose (ARI's
	 * stored-recording file download); this capture/cursor pair is never
	 * meant to be played back as audio through Asterisk's normal
	 * ast_readaudio/streamfile path, so read() intentionally reports EOF
	 * rather than attempt to frame arbitrary (possibly non-audio, in the
	 * .cursor case) bytes as AST_FRAME_VOICE.
	 */
	(void) s;
	*whennext = 0;
	return NULL;
}

static int drts_format_write(struct ast_filestream *s, struct ast_frame *f)
{
	/* Not used: func_drts_paired_recording.c writes committed frames and
	 * the cursor sidecar directly via stdio, not through this format's
	 * write path. Present only so ast_format_def's vtable is complete. */
	(void) s;
	(void) f;
	return -1;
}

static int drts_format_seek(struct ast_filestream *s, off_t sample_offset, int whence)
{
	(void) s;
	(void) sample_offset;
	(void) whence;
	return -1;
}

static int drts_format_trunc(struct ast_filestream *s)
{
	(void) s;
	return -1;
}

static off_t drts_format_tell(struct ast_filestream *s)
{
	(void) s;
	return -1;
}

static struct ast_format_def drts_paired_pcm_format = {
	.name = "drts_paired_pcm",
	.exts = DRTS_PAIRED_PCM_EXTS,
	.open = drts_format_open,
	.rewrite = drts_format_rewrite,
	.write = drts_format_write,
	.seek = drts_format_seek,
	.trunc = drts_format_trunc,
	.tell = drts_format_tell,
	.read = drts_format_read,
	.buf_size = 0,
};

static struct ast_format_def drts_paired_cursor_format = {
	.name = "drts_paired_cursor",
	.exts = DRTS_PAIRED_CURSOR_EXTS,
	.open = drts_format_open,
	.rewrite = drts_format_rewrite,
	.write = drts_format_write,
	.seek = drts_format_seek,
	.trunc = drts_format_trunc,
	.tell = drts_format_tell,
	.read = drts_format_read,
	.buf_size = 0,
};

static int load_module(void)
{
	if (ast_format_def_register(&drts_paired_pcm_format)) {
		return AST_MODULE_LOAD_DECLINE;
	}
	if (ast_format_def_register(&drts_paired_cursor_format)) {
		ast_format_def_unregister(drts_paired_pcm_format.name);
		return AST_MODULE_LOAD_DECLINE;
	}
	return AST_MODULE_LOAD_SUCCESS;
}

static int unload_module(void)
{
	ast_format_def_unregister(drts_paired_cursor_format.name);
	ast_format_def_unregister(drts_paired_pcm_format.name);
	return 0;
}

AST_MODULE_INFO_STANDARD(ASTERISK_GPL_KEY, "DRTS paired capture + cursor file formats");
