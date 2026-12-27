/**
 * The identifier of the deployed package. `tools/kody-stage/stage.mjs` replaces this file in the staged tree
 * with a hash of the content of the staged package, so a new deployment has a new identifier. In the
 * repository (tests, local runs) it stays `unstaged`.
 */
export const DEPLOYMENT_ID = "unstaged";
