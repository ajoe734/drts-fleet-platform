# Resolve the paired recording on the original call

Run the single hosted DB fixture with the existing isolated SIP option. Keep the two modes separate. Only a result with `mode=real_pbx_same_call` runs this check. The caller gives DTMF recording consent after the opening test clip. Synthetic tool input drives booking. The PBX, its two media tracks, the recording journal, the Worker recorder, the queue and PostGIS are real in the isolated test. The object service is an ephemeral versioned memory store. This gives no credit for external calls, GCS, a live agent or a paid model.

The recording grant binds the admitted call, session and carrier leg. The PBX capture UUID separately identifies the spool. The access token, PCM, private identifiers and temporary audio must never enter the retained report. Keep the normal 8 s / 12 s cursor limits.

1. Match both active media directions against the original test clips. Seal a recording checkpoint before booking or closing. Confirm exactly one consent event and a deferred dispatch item. Cross-call scope, a missing version and a changed digest must all fail.
2. Read the actual same-call StasisEnd and the matching stored close event. Verify both final tracks, closure, and authority. A grant for another leg or for the capture UUID must fail.
3. Temporarily make only this checkpoint version unavailable through the test store. Exercise the normal finalize job. It must fail and leave no verified receipt or CRM binding. The dispatch item remains pending with no job, assignment or driver task.
4. Restore access and honor the queue's own retry time. The same work item must finish on attempt two. Read back each immutable version, compare the exact bytes and authority, and repeat finalization without adding versions. The original dispatch item must wake and produce one linked job, offer and driver task. Verify cleanup before using the result.

The non-hosted `paired-archive-pbx.test.ts` cases run without an external provider. They isolate direction and version errors. Use the hosted case to test the actual queue and the SQL state. A missing resource, incomplete call or skipped hosted suite is never a passing SIP result.
