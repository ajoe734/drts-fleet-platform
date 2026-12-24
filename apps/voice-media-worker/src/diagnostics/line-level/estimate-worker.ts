// Runs one estimate on a thread of its own. The audio is moved here, not
// copied, and is gone when the thread ends.
import { parentPort, workerData } from "node:worker_threads";
import { estimateEcho, type EchoInput } from "./estimate-echo";

parentPort?.postMessage(estimateEcho(workerData as EchoInput));
