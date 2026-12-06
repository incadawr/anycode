/** Install the Electron utility-process control channel over Node's fork IPC. */
export function installParentPortShim(): void {
  if (process.parentPort || !process.send) return;
  // A server crash must not leave a model turn running in an orphan host.
  process.once("disconnect", () => process.exit(0));
  const send = process.send.bind(process);
  const pending: unknown[] = [];
  const listeners: Array<(event: { data: unknown; ports: never[] }) => void> = [];
  process.on("message", (data) => {
    if (!listeners.length) pending.push(data);
    else for (const listener of listeners) listener({ data, ports: [] });
  });
  const parentPort = {
    postMessage(message: unknown): void {
      if (process.connected) send(message, () => { /* parent may disconnect during shutdown */ });
    },
    on(event: "message", listener: (event: { data: unknown; ports: never[] }) => void) {
      if (event === "message") {
        listeners.push(listener);
        for (const data of pending.splice(0)) listener({ data, ports: [] });
      }
      return this;
    },
  };
  Object.defineProperty(process, "parentPort", { value: parentPort, configurable: true });
}
