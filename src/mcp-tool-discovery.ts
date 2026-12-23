import { z } from "zod";

const CursorSchema = z
  .object({
    version: z
      .string()
      .min(1)
      .max(128)
      .describe("Catalog deployment identity.")
      .meta({ examples: ["deployment-id"] }),
    query: z
      .string()
      .min(1)
      .max(200)
      .describe("Normalized query this cursor continues.")
      .meta({ examples: ["account"] }),
    offset: z
      .int()
      .min(0)
      .max(10000)
      .describe("Next result offset in that catalog.")
      .meta({ examples: [3] }),
  })
  .strict();

export const SearchToolsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe(
        "Exact tool name or words describing the task, for example account history.",
      )
      .meta({ examples: ["get_account_history"] }),
    compact: z
      .boolean()
      .optional()
      .describe(
        "Set true for call inputs and permissions without output schemas or optional analytics fields.",
      )
      .meta({ examples: [true] }),
    cursor: CursorSchema.optional()
      .describe(
        "Unchanged next_cursor from the previous page; omit to start a search.",
      )
      .meta({
        examples: [
          { version: "current-deployment-id", query: "account", offset: 3 },
        ],
      }),
  })
  .strict();

const JsonDocumentSchema = z.record(z.string(), z.json());
const ToolDefinitionSchema = z
  .object({
    name: z.string(),
    title: z.string(),
    description: z.string(),
    inputSchema: JsonDocumentSchema,
    outputSchema: JsonDocumentSchema.optional(),
    annotations: z
      .object({
        readOnlyHint: z.boolean(),
        destructiveHint: z.boolean(),
        idempotentHint: z.boolean(),
        openWorldHint: z.boolean(),
      })
      .strict(),
    execution: z.object({ taskSupport: z.literal("optional") }).strict(),
    _meta: z
      .object({ "metagraph.sh/auth_required": z.boolean() })
      .strict()
      .optional(),
  })
  .strict();

export const SearchToolsOutputSchema = z
  .object({
    tools: z.array(ToolDefinitionSchema).max(3),
    total: z.int().min(0),
    next_cursor: CursorSchema.nullable(),
  })
  .strict();

export const InvokeToolInputSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,127}$/)
      .describe(
        "Exact discovered tool name. Invocation bridges cannot invoke each other.",
      )
      .meta({ examples: ["get_more_tools"] }),
    arguments: z
      .record(z.string(), z.unknown())
      .describe(
        "Arguments matching the discovered inputSchema; target validation and permissions apply.",
      )
      .meta({ examples: [{}] }),
  })
  .strict();

// The result is the target tool's complete structuredContent, described by the
// exact outputSchema returned by search_tools. No target fields are projected.
export const InvokeToolOutputSchema = JsonDocumentSchema;

export type SearchToolsPageSize = 1 | 2 | 3;

// Opt-in endpoint configuration leaves tool schemas and existing clients intact.
export function searchToolsPageSizeForUrl(url: URL): SearchToolsPageSize {
  const size = url.searchParams.get("search_page_size");
  return size === "1" ? 1 : size === "2" ? 2 : 3;
}

// Words that carry no capability. A question such as "what is the price of a
// subnet" has two terms an agent means and five it does not; counting the five
// made every natural-language query fail the all-terms test and return nothing.
const FILLER_TERMS = new Set(
  (
    "a about an and any are at be been being by can could did do does for from " +
    "get getting give has have how i if in into is it its latest me much my " +
    "need now of on or our please recent right s should show tell that the " +
    "their there these this those to today us want was we were what when where " +
    "which who whose why will with would you your"
  ).split(" "),
);

// The catalog's own word for something callers name differently. Kept to the
// cases where the caller's word appears in almost no tool at all.
const TERM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  wallet: ["account"],
  address: ["account"],
  apy: ["yield"],
  apr: ["yield"],
  transaction: ["extrinsic"],
  transactions: ["extrinsics"],
  funded: ["funding"],
  delegators: ["nominators"],
  delegator: ["nominator"],
  version: ["runtime"],
  mine: ["miner", "opportunities"],
  mining: ["miner", "opportunities"],
  validating: ["validator"],
  staking: ["stake"],
  staked: ["stake"],
  staker: ["nominator"],
  hold: ["balance", "portfolio", "holdings"],
  holds: ["balance", "portfolio", "holdings"],
  own: ["owner", "portfolio"],
  owns: ["owner", "ownership"],
  owned: ["owner", "ownership"],
  earn: ["emission", "yield"],
  earning: ["emission", "yield"],
  earns: ["emission", "yield"],
  register: ["registration", "registrations"],
  registered: ["registration", "registrations"],
  deregistered: ["deregistration", "deregistrations"],
  api: ["surface", "surfaces", "apis"],
  biggest: ["top"],
  largest: ["top"],
  best: ["top", "leaderboards"],
  sent: ["transfer", "transfers"],
  send: ["transfer", "transfers"],
  changed: ["changelog", "changes"],
  new: ["changelog", "changes"],
  working: ["health"],
  down: ["incident", "incidents", "health"],
  risky: ["insider"],
  risk: ["insider"],
};

// A subnet id, a block height or an address names the subject of the question,
// not a capability, and no tool's text contains it.
const SUBJECT_TERM = /^(?:\d+|0x[0-9a-f]+|sn\d+|5[1-9a-z]{46,47})$/;

// The forms of one query term that count as a match: the term itself, its
// catalog aliases, and its singular (tool names are singular: "subnets" must
// find get_subnet).
export function searchTermForms(term: string): string[] {
  const forms = [term, ...(TERM_ALIASES[term] ?? [])];
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) {
    forms.push(term.slice(0, -1));
  }
  return forms;
}

// The capability-bearing terms of a query. A query made only of filler keeps
// its words: something typed is still better searched for than discarded.
export function searchQueryTerms(query: string): string[] {
  const words = query.split(/[\s_?!.,:;'\u2019"-]+/).filter(Boolean);
  const meaningful = words.filter(
    (word) => !FILLER_TERMS.has(word) && !SUBJECT_TERM.test(word),
  );
  return meaningful.length ? meaningful : words;
}

// Where a term matched decides how much it says about the tool. A whole word
// of the name is the tool's subject; a mention in the description is context.
const NAME_WORD_SCORE = 8;
const NAME_SCORE = 5;
const TITLE_SCORE = 3;
const DESCRIPTION_SCORE = 1;

// Task vocabulary travels with the specific operation. A global synonym
// for "calculated" would promote emissions even on a fee question.
const TASK_VOCABULARY = new Map([
  ["list_chain_events", "pool liquidity tax events poolliquiditytaxed"],
  [
    "get_economics",
    "pool liquidity tax rate bps lending rates short long apr limits",
  ],
  [
    "get_chain_tokenomics",
    "tao removal mode burn burned recycle recycled totals",
  ],
  [
    "get_emission_pipeline",
    "subnet emissions calculated calculation formula explain price credited flow gates maturity lambda decay rank",
  ],
  [
    "get_subnet_emission_split",
    "subnet emissions split miners validators owner",
  ],
  [
    "get_account_locks",
    "wallet open short long buy lending positions root collateral",
  ],
  [
    "get_account_lending",
    "wallet short long borrow interest rate apr owed liquidation expiry",
  ],
  [
    "get_subnet_lending",
    "short long borrow cost interest rate apr utilization open interest",
  ],
  ["get_account_funding", "wallet funded origin source"],
  [
    "get_account_performance",
    "wallet portfolio performance profit loss gains cash flows returns explain",
  ],
  [
    "get_watchlist_changes",
    "what changed across my watchlist watched subnets since yesterday today week",
  ],
  ["get_runtime", "runtime version block chain"],
  [
    "get_runtime_upgrade",
    "runtime upgrade release notes changes calls events storage",
  ],
  ["get_extrinsic", "transaction receipt hash status"],
  ["get_account_balance_history", "wallet balance changes history"],
  ["get_validator_nominators", "validator delegators"],
  ["get_coverage", "indexed data coverage"],
  ["get_account_balance", "wallet tao hold"],
  ["get_account_portfolio", "wallet tao hold value stake"],
  ["find_subnet_opportunities", "subnet mine miner best register"],
  ["get_subnet_cost_to_participate", "register miner validator cost price"],
  ["list_global_validators", "stake with best top apy"],
  ["get_tao_usd", "price of tao in dollars"],
  ["get_subnet_ohlc", "alpha price history candles chart"],
  ["get_subnet_economics", "alpha price measured staker yield bps"],
  ["get_deregistration_ranking", "deregistered next subnets risk pruning"],
  ["how_do_i_call", "api example subnet"],
  ["find_subnet_for_task", "api inference call"],
  ["get_subnet_health", "api up working status"],
  ["get_best_rpc_endpoint", "up working healthy"],
  ["get_subnet_owner_links", "who owns related accounts"],
  ["get_subnet_insider_score", "owner risk trust"],
  ["list_schemas", "openapi spec swagger"],
  ["get_feed", "changes changelog news network"],
]);

function termScore(
  forms: readonly string[],
  nameWords: readonly string[],
  name: string,
  title: string,
  description: string,
): number {
  if (forms.some((form) => nameWords.includes(form))) return NAME_WORD_SCORE;
  if (forms.some((form) => name.includes(form))) return NAME_SCORE;
  if (forms.some((form) => title.includes(form))) return TITLE_SCORE;
  return forms.some((form) => description.includes(form))
    ? DESCRIPTION_SCORE
    : 0;
}

/**
 * Ranked tool search.
 *
 * An exact tool name returns that tool alone. Otherwise every tool matching
 * ALL the query's terms is returned, best first: a term in the tool's name
 * outranks one in its title, which outranks one in its description, and the
 * exact subject wins ties before catalog order. Before this, matches came back in catalog
 * order, so the first page of three was whichever tools happened to be
 * declared first -- "subnet price history" opened with tools that only
 * mention those words in passing.
 *
 * When no tool matches every term, the tools whose name or title carries at
 * least half of them are returned instead, closest first. A plain-language
 * question used to return nothing at all, which an agent reads as "no such
 * capability".
 *
 * The order is a pure function of the catalog and the query, so a cursor's
 * offset means the same thing on every page.
 */
export function searchToolDefinitions<
  T extends { name: string; title: string; description: string },
>(
  tools: readonly T[],
  input: z.infer<typeof SearchToolsInputSchema>,
  version: string,
  pageSize: SearchToolsPageSize = 3,
  descriptionSuffix = "",
) {
  const query = input.query.toLowerCase();
  if (
    input.cursor &&
    (input.cursor.version !== version || input.cursor.query !== query)
  ) {
    throw new Error(
      "Tool catalog or query changed; restart search_tools without cursor.",
    );
  }
  const offset = input.cursor?.offset ?? 0;
  const exact = tools.filter((tool) => tool.name === query);
  const matches = exact.length
    ? exact
    : rankedMatches(tools, query, descriptionSuffix);
  const page = matches.slice(offset, offset + pageSize);
  const next = offset + page.length;
  return {
    tools: page,
    total: matches.length,
    next_cursor:
      next < matches.length ? { version, query, offset: next } : null,
  };
}

function rankedMatches<
  T extends { name: string; title: string; description: string },
>(tools: readonly T[], query: string, descriptionSuffix: string): T[] {
  const words = searchQueryTerms(query);
  const subject = words.join("_");
  const terms = words.map(searchTermForms);
  const scored = tools
    .map((tool, index) => {
      const name = tool.name.toLowerCase();
      const scores = terms.map((forms) =>
        termScore(
          forms,
          name.split("_"),
          name,
          `${tool.title.toLowerCase()} ${TASK_VOCABULARY.get(name) ?? ""}`,
          `${tool.description}${descriptionSuffix}`.toLowerCase(),
        ),
      );
      return {
        tool,
        index,
        exactSubject: Number(name.replace(/^(get|list)_/, "") === subject),
        matched: scores.filter((score) => score > 0).length,
        strong: scores.filter((score) => score >= TITLE_SCORE).length,
        score: scores.reduce((sum, score) => sum + score, 0),
      };
    })
    .filter((entry) => entry.matched > 0);
  const complete = scored.filter((entry) => entry.matched === terms.length);
  const named = scored.filter((entry) => entry.strong * 2 >= terms.length);
  const strongest = (entries: typeof scored) =>
    Math.max(0, ...entries.map((entry) => entry.strong));
  // Every term when some tool has them all, unless those are passing mentions
  // and another tool is named for more of it. Otherwise the closest tools: at
  // least half the terms, each in the name or title. A passing mention in a
  // description is too weak to stand in for a term the tool lacks -- two-letter
  // fragments occur in most descriptions, and a query for something the
  // catalog does not have must still come back empty.
  const candidates =
    complete.length && strongest(complete) >= strongest(named)
      ? complete
      : named;
  return candidates
    .sort(
      (a, b) =>
        b.strong - a.strong ||
        b.score - a.score ||
        b.exactSubject - a.exactSubject ||
        a.index - b.index,
    )
    .map((entry) => entry.tool);
}
