/**
 * Bittensor protocol facts — the ones that are structurally fixed, not live data.
 *
 * The subnet COUNT is not one of them. This module once held a 128-slot cap so
 * a page title could state the number without a fetch; the chain then raised
 * its subnet limit and registered netuids past 128, and every title carrying
 * the constant understated the network it described. Copy names the groups
 * (application subnets, root) and never a count: the directory renders every
 * netuid the chain reports, whatever that is today.
 *
 * Dependency-free on purpose, like identity.ts: imported by route `head()`
 * (which runs in the Worker) and by components (which run in the browser).
 */

/** Root — governance and emission routing, not an application subnet. */
export const ROOT_NETUID = 0;
