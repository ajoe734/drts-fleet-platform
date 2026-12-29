/**
 * Closes the per-call helpers together, each within the same limit. A helper
 * that cannot close is named instead of holding the run: `server.close()`
 * waits for ever on a WebSocket whose peer was killed. Names only, no detail.
 */
export async function closeAll(helpers, limitMs = 5000) {
  const unclosed = [];
  await Promise.all(
    Object.entries(helpers).map(async ([name, close]) => {
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, limitMs, false);
      });
      try {
        const closed = Promise.resolve()
          .then(close)
          .then(() => true);
        if (!(await Promise.race([closed, late]))) unclosed.push(name);
      } catch {
        unclosed.push(name);
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return unclosed.sort();
}
