/**
 * The views a reader picks from. A validator is a UID holding a validator
 * permit; a miner is every other UID. Immune and inactive cut across both.
 *
 * Its own module because the route's search schema reads it: a route
 * definition loads with the global entry, and importing the role list from the
 * metagraph logic would carry that whole module there too.
 */
export const NEURON_ROLES = ["all", "validators", "miners", "immune", "inactive"] as const;
export type NeuronRole = (typeof NEURON_ROLES)[number];
