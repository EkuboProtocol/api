import type { Sql } from "postgres";
import type { HistoryCursor, HistorySnapshot } from "./positionHistoryCursor";

export type HistoryPageRequest = {
  chainId: bigint;
  locker: string;
  id: string;
  limit: number;
  cursor: HistoryCursor | null;
};

type SnapshotColumns = Omit<HistorySnapshot, "block_number"> & {
  block_number_snapshot: string;
  last_nonempty_block: string | null;
};

export function queryPositionHistoryPage<Row>(
  sql: Sql<{ bigint: bigint }>,
  { chainId, locker, id, limit, cursor }: HistoryPageRequest,
) {
  const {
    block_number: height,
    block_hash: hash,
    fork_counter: fork,
  } = cursor?.snapshot ?? {
    block_number: null,
    block_hash: null,
    fork_counter: null,
  };
  const lastId = cursor?.event_id ?? null;
  const lastType = cursor?.source_type ?? null;
  const lastNonemptyBlock = cursor === null ? null : cursor.last_nonempty_block;
  const firstPage = cursor === null;
  // A single statement keeps the head, fork check, membership and page in one
  // MVCC snapshot. Empty blocks are not retained in blocks (indexer migration 122).
  return sql<
    (SnapshotColumns & ((Row & { event_id: bigint }) | { event_id: null }))[]
  >`
    WITH fence AS (
      SELECT ic.chain_id,
             COALESCE(${height}::bigint, ic.head_block_number) AS height,
             COALESCE(${hash}::numeric, ic.head_block_hash) AS hash,
             COALESCE(${fork}::bigint, ic.fork_counter) AS fork
      FROM indexer_cursor ic
      WHERE ic.chain_id = ${chainId}
        AND ic.head_block_number IS NOT NULL
        AND ic.head_block_hash IS NOT NULL
        AND (${firstPage} OR (
          ic.head_block_number >= ${height}::bigint
          AND ic.fork_counter = ${fork}::bigint
          AND CASE WHEN ic.head_block_number = ${height}::bigint
            THEN ic.head_block_hash = ${hash}::numeric
            ELSE NOT EXISTS (
              SELECT 1 FROM blocks b
              WHERE b.chain_id = ic.chain_id
                AND b.block_number = ${height}::bigint
                AND b.block_hash <> ${hash}::numeric
            ) END
        ))
    ), anchored AS (
      -- A previously empty suffix can acquire events on a reorg without
      -- deleting an eventful block (which is what bumps fork_counter).
      SELECT fence.*, (
        SELECT b.block_number FROM blocks b
        WHERE b.chain_id = fence.chain_id AND b.block_number <= fence.height AND b.num_events > 0
        ORDER BY b.block_number DESC LIMIT 1
      ) AS last_nonempty_block
      FROM fence
    ), bounds AS MATERIALIZED (
      -- Everything below takes the chain from this list, as a column. The
      -- planner is never given it as a constant: for a chain its statistics
      -- do not know it takes a constant to match no rows, so probing an index
      -- for one row and reading everything the chain has cost it the same,
      -- and the size of the indexes decides which of the two runs.
      SELECT chain_id, height, hash, fork, last_nonempty_block,
             LEAST(9223372036854775807, (height::numeric + 1) * 4294967296 - 9223372036854775808)::bigint AS upper_event_id,
             ${lastId}::bigint AS last_id,
             ${lastType}::int AS last_type
      FROM anchored
      WHERE ${firstPage} OR last_nonempty_block IS NOT DISTINCT FROM ${lastNonemptyBlock}::bigint
    ), mints AS (
      SELECT nft.chain_id, nft.emitter, nlm.locker,
             nft_token_salt(nlm.token_id_transform, nft.token_id) AS salt
      FROM nonfungible_token_transfers nft
      CROSS JOIN bounds
      LEFT JOIN nft_locker_mappings nlm
        ON nlm.chain_id = nft.chain_id AND nlm.nft_address = nft.emitter
      WHERE nft.chain_id = bounds.chain_id AND nft.token_id = ${id}::numeric
        AND nft.from_address = 0 AND nft.block_number <= bounds.height
        AND (nft.emitter = ${locker}::numeric OR nlm.locker = ${locker}::numeric)
    ), positions AS MATERIALIZED (
      -- The core position the NFT names: a locker and a salt. The salt alone
      -- would also match the positions of other lockers.
      SELECT DISTINCT chain_id, COALESCE(locker, emitter) AS locker, salt FROM mints
    ), page AS (
      SELECT events.*
      FROM (
        SELECT 0 AS type, nft.event_id, nft.block_number, nft.transaction_hash,
               nft.from_address, nft.to_address, NULL::numeric AS liquidity_delta,
               NULL::numeric AS delta0, NULL::numeric AS delta1, NULL::text AS reward_amount,
               NULL::bigint AS pool_key_id, NULL::int AS lower_bound, NULL::int AS upper_bound
        FROM nonfungible_token_transfers nft CROSS JOIN bounds
        WHERE nft.chain_id = bounds.chain_id AND nft.token_id = ${id}::numeric
          AND nft.from_address <> 0 AND nft.to_address <> 0
          AND nft.event_id <= bounds.upper_event_id
          AND (bounds.last_id IS NULL OR (nft.event_id, 0) < (bounds.last_id, bounds.last_type))
          AND (nft.emitter = ${locker}::numeric OR EXISTS (
            SELECT 1 FROM nft_locker_mappings nlm WHERE nlm.chain_id = nft.chain_id
              AND nlm.nft_address = nft.emitter AND nlm.locker = ${locker}::numeric
          ))
        UNION ALL
        SELECT 1, pu.event_id, pu.block_number, pu.transaction_hash,
               NULL, NULL, pu.liquidity_delta, pu.delta0, pu.delta1, NULL,
               pu.pool_key_id, pu.lower_bound, pu.upper_bound
        FROM position_updates pu CROSS JOIN bounds
        WHERE pu.event_id <= bounds.upper_event_id
          AND (bounds.last_id IS NULL OR (pu.event_id, 1) < (bounds.last_id, bounds.last_type))
          AND (pu.chain_id, pu.locker, pu.salt) IN (SELECT chain_id, locker, salt FROM positions)
        UNION ALL
        SELECT 2, pfc.event_id, pfc.block_number, pfc.transaction_hash,
               NULL, NULL, NULL, pfc.delta0, pfc.delta1, NULL,
               pfc.pool_key_id, pfc.lower_bound, pfc.upper_bound
        FROM position_fees_collected pfc CROSS JOIN bounds
        WHERE pfc.event_id <= bounds.upper_event_id
          AND (bounds.last_id IS NULL OR (pfc.event_id, 2) < (bounds.last_id, bounds.last_type))
          AND (pfc.chain_id, pfc.locker, pfc.salt) IN (SELECT chain_id, locker, salt FROM positions)
        UNION ALL
        SELECT 3, vrc.event_id, vrc.block_number, vrc.transaction_hash,
               NULL, NULL, NULL, NULL, NULL, vrc.amount::text,
               NULL, NULL, NULL
        FROM ve33_rewards_claimed vrc CROSS JOIN bounds
        WHERE vrc.event_id <= bounds.upper_event_id
          AND (bounds.last_id IS NULL OR (vrc.event_id, 3) < (bounds.last_id, bounds.last_type))
          AND (vrc.chain_id, vrc.owner, vrc.salt) IN (SELECT chain_id, locker, salt FROM positions)
      ) events
      ORDER BY events.event_id DESC, events.type DESC
      LIMIT ${limit + 1}
    )
    SELECT bounds.height::text AS block_number_snapshot, bounds.hash::text AS block_hash,
           bounds.fork::text AS fork_counter, bounds.last_nonempty_block::text, page.*,
           -- Looked up for the rows of this page, as a subquery and not a join.
           -- Joined to the events, a chain the statistics of blocks did not
           -- know was planned as a single block, and the events were gathered
           -- again for every block the chain has.
           (SELECT b.block_time FROM blocks b
            WHERE b.chain_id = bounds.chain_id AND b.block_number = page.block_number) AS timestamp,
           pk.pool_id,
           -- The pool price an update was made at: the price after the latest
           -- earlier swap, else the initial one. Looked up for this page only.
           CASE WHEN page.type = 1 THEN COALESCE(
             (SELECT s.sqrt_ratio_after FROM swaps s
              WHERE s.pool_key_id = page.pool_key_id AND s.event_id < page.event_id
              ORDER BY s.event_id DESC LIMIT 1),
             (SELECT pi.sqrt_ratio FROM pool_initializations pi
              WHERE pi.pool_key_id = page.pool_key_id LIMIT 1)
           ) END AS sqrt_ratio
    FROM bounds LEFT JOIN page ON true
    LEFT JOIN pool_keys pk ON pk.pool_key_id = page.pool_key_id
    ORDER BY page.event_id DESC, page.type DESC
  `;
}
