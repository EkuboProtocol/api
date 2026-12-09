import type { Fragment, Sql } from "postgres";
import type { RawErc20TokenRow } from "../../queries";

export const LAUNCHY_CHAIN_ID = 0x534e5f4d41494en;
export const LAUNCHY_ONLY_PRIORITY = -1;

const TOKEN_CLASSES = [
  // The origin view verifies provenance. These classes supply the missing
  // decimals (18) for view-only metadata, as in the token export.
  0xb8619bf77e14fec7e3cf169b913079130032683f2d2b479187f6507509732bn,
  0x6000107f1e05731f8d97fb547c9f96b4f393f5ba34b95b4d1b4828bdc74be93n,
].map(String);

type TokenSql = Sql<{ bigint: bigint }>;

// Match the export's big-endian printable ASCII decoding, retaining the raw
// word (hex) for invalid or blank text. Decode in SQL so search precedes LIMIT.
function shortString(sql: TokenSql, word: Fragment) {
  // Convert the felt in 56-bit chunks so PostgreSQL's native to_hex can
  // handle it without a PL/pgSQL loop per hex digit during symbol search.
  const chunk = (shift: bigint) =>
    sql`lpad(to_hex(mod(div(${word}, ${(1n << shift).toString()}::numeric), 72057594037927936)::bigint), 14, '0')`;
  const hex = sql`('0x' || COALESCE(NULLIF(ltrim(
    ${chunk(224n)} || ${chunk(168n)} || ${chunk(112n)} || ${chunk(56n)} || ${chunk(0n)}, '0'), ''), '0'))`;
  return sql`
    CASE WHEN ${hex} ~ '^0x([2-6][0-9a-f]|7[0-9a-e])+$'
          AND ${hex} !~ '^0x(20)+$'
      THEN convert_from(decode(substr(${hex}, 3), 'hex'), 'UTF8')
      ELSE ${hex}
    END
  `;
}

export function tokenSymbolMatches(sql: TokenSql, search?: string) {
  const term = search?.trim();
  return term
    ? sql`(token_symbol ILIKE ${term + "%"} OR token_symbol ILIKE ${"%" + term})`
    : sql`TRUE`;
}

function supportedOrigin(sql: TokenSql) {
  return sql`o.origin = 'launchy' AND o.token_class = ANY(${`{${TOKEN_CLASSES.join(",")}}`}::numeric[])`;
}

function hasNoIndependentToken(sql: TokenSql) {
  return sql`NOT EXISTS (
    SELECT 1 FROM erc20_tokens t
    WHERE t.chain_id = o.chain_id AND t.token_address = o.token_address
  )`;
}

// Filter indexed creation symbols and shared metadata before probing the
// canonical address view. A matching creation alone never proves origin.
function matchingLaunchyOrigins(
  sql: TokenSql,
  addressCondition: Fragment,
  search?: string,
) {
  return sql`
    WITH candidates AS NOT MATERIALIZED (
      SELECT chain_id, token_address, token_symbol FROM starknet_launchy_symbol_candidates_v1 o
      WHERE chain_id = ${LAUNCHY_CHAIN_ID} AND ${addressCondition}
        AND ${tokenSymbolMatches(sql, search)}
        AND ${hasNoIndependentToken(sql)}
    )
    SELECT canonical.chain_id, canonical.token_address, canonical.name_word,
      canonical.initial_supply, candidates.token_symbol
    FROM candidates
    CROSS JOIN LATERAL (
      SELECT * FROM starknet_launchy_origin_v1 o
      WHERE o.chain_id = candidates.chain_id AND o.token_address = candidates.token_address
        AND ${supportedOrigin(sql)}
      LIMIT 1
    ) canonical
  `;
}

// An independent token row always wins, even if it is below the caller's
// visibility threshold. The anti-join must inspect the unfiltered table.
export function launchyOnlyMetadata(
  sql: TokenSql,
  addressCondition: Fragment,
  search?: string,
  pageSize?: number,
) {
  const missing =
    pageSize !== undefined
      ? matchingLaunchyOrigins(sql, addressCondition, search)
      : sql`
      SELECT o.chain_id, o.token_address, o.name_word, o.initial_supply,
        ${shortString(sql, sql`o.symbol_word`)} AS token_symbol
      FROM starknet_launchy_origin_v1 o
      WHERE o.chain_id = ${LAUNCHY_CHAIN_ID} AND ${supportedOrigin(sql)} AND ${addressCondition}
        AND ${hasNoIndependentToken(sql)}
    `;
  return sql`
    WITH missing AS NOT MATERIALIZED (${missing})
    SELECT o.chain_id, o.token_address,
      ${shortString(sql, sql`o.name_word`)} AS token_name, o.token_symbol,
      18::int2 AS token_decimals, NULL::text AS logo_url,
      ${LAUNCHY_ONLY_PRIORITY}::int2 AS visibility_priority,
      -1::int2 AS sort_order, o.initial_supply AS total_supply
    FROM missing o
    ${pageSize === undefined ? sql`` : sql`ORDER BY token_address LIMIT ${pageSize}`}
  `;
}

export function withLaunchyOrigin(sql: TokenSql, selected: Fragment) {
  // Resolve the selected Starknet addresses once. An uncorrelated membership
  // map avoids a generic plan pairing every selected row with every origin.
  return sql<RawErc20TokenRow[]>`
    WITH selected AS MATERIALIZED (${selected})
    SELECT selected.*,
      CASE WHEN selected.chain_id = ${LAUNCHY_CHAIN_ID} THEN NULLIF(
        (SELECT jsonb_object_agg(trim_scale(token_address)::text, TRUE)
         FROM starknet_launchy_origin_v1
         WHERE chain_id = ${LAUNCHY_CHAIN_ID} AND origin = 'launchy'
           AND token_address = ANY(ARRAY(
             SELECT token_address FROM selected WHERE chain_id = ${LAUNCHY_CHAIN_ID}
           ))) ? trim_scale(selected.token_address)::text,
        FALSE
      ) END AS launchy
    FROM selected
    ORDER BY visibility_priority DESC, chain_id, token_address
  `;
}
