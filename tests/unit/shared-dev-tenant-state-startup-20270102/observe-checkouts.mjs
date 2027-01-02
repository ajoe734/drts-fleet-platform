// Probe-only timing at the driver boundary. Forward the real pg-pool
// callback (Pool.query) or promise (Pool.connect), including its error.
import { createRequire } from "node:module";
const { Pool } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("pg");
const connect = Pool.prototype.connect;
Pool.prototype.connect = function (callback) {
  const start = Date.now();
  const observe = (error) => {
    if (error)
      console.log("checkout failed", Date.now() - start, error.message);
  };
  if (callback) {
    return connect.call(this, (error, ...args) => {
      observe(error);
      callback(error, ...args);
    });
  }
  const result = connect.call(this);
  result.catch(observe);
  return result;
};
