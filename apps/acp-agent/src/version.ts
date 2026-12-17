/**
 * The version the IDE sees in `agentInfo`. The shim build
 * (`scripts/build.mjs`) replaces `__ANYCODE_ACP_VERSION__` with the app
 * version read from package.json; an unbundled run (the unit tests) has no
 * such constant and reports the placeholder below.
 */
declare const __ANYCODE_ACP_VERSION__: string | undefined;

export const AGENT_VERSION: string = typeof __ANYCODE_ACP_VERSION__ === "string" ? __ANYCODE_ACP_VERSION__ : "0.0.0";
