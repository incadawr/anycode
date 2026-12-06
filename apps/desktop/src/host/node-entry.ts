import { installParentPortShim } from "./parent-port-shim.js";

installParentPortShim();
await import("./index.js");
