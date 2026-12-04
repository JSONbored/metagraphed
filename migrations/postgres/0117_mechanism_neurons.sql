-- Each mechanism's own neuron state (#13162, runtime v490; epic #13142).
--
-- A subnet may run up to 16 mechanisms (sub-subnets); ten of mainnet's 133
-- run two. The chain keys a mechanism's per-UID state by its storage index,
-- netuid + mechid * 4096 (pallets/subtensor/src/subnets/mechanism.rs), for
-- exactly these items: Incentive, LastUpdate, Weights and Bonds (and the
-- ConsensusByMechanism the census already holds as a subnet value).
-- Everything else a neuron row carries -- registration, activity, permits,
-- consensus, dividends, validator trust, emission and stake -- is keyed by
-- the subnet alone, and the runtime's own get_mechagraph is the subnet's
-- metagraph with Incentive and LastUpdate swapped in.
--
-- So mechanism 0 stays where it is, in state.metagraph_epochs and
-- state.metagraph_current (migration 0070), which every neuron read keys by
-- the subnet; Weights and Bonds are already per index in state.weights and
-- state.bond_epochs (0073). This migration adds the one missing piece: each
-- mechanism above 0's Incentive and LastUpdate, keyed (netuid, mechid, ...),
-- written by the metagraph family in the same chunk as its subnet's
-- metagraph, so a mechanism row and the metagraph it overlays are one pass.
--
-- The same two shapes as the metagraph's: one row per mechanism and epoch,
-- written at the first observation after the epoch ran (every mechanism of a
-- subnet runs in the subnet's epoch), and one current row per mechanism,
-- rewritten only when a value changed. Each array is indexed by UID (element
-- 1 is UID 0); incentive is the chain's u16 parts of 65535 and last_update a
-- block. The arrays keep the chain's own length: the reader pads a short one
-- with zeros, as a ValueQuery default reads.
--
-- Numbered 0117 after 0114 to 0116, which the runtime v490 change holds
-- and which lands first; it renumbers to the next free number if that
-- change's numbers move.

CREATE TABLE state.mechanism_epochs (
    netuid integer NOT NULL CHECK (netuid BETWEEN 0 AND 4095),
    mechid smallint NOT NULL CHECK (mechid BETWEEN 1 AND 15),
    block_number bigint NOT NULL CHECK (block_number >= 0),
    block_time timestamptz NOT NULL,
    epoch_block bigint NOT NULL CHECK (epoch_block >= 0 AND epoch_block <= block_number),
    incentive integer[] NOT NULL,
    last_update bigint[] NOT NULL,
    PRIMARY KEY (netuid, mechid, block_number),
    UNIQUE (netuid, mechid, epoch_block)
);

-- Each mechanism as the newest pass observed it. A mechanism the chain no
-- longer runs (its subnet's MechanismCountCurrent fell, or the subnet left)
-- has no row; the epoch rows above are the history.
CREATE TABLE state.mechanism_current (LIKE state.mechanism_epochs INCLUDING CONSTRAINTS);
ALTER TABLE state.mechanism_current ADD PRIMARY KEY (netuid, mechid);
