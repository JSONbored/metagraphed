import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { WatchlistChangesArtifactSchema } from "../routes/watchlist-changes.ts";

export const GetWatchlistChangesInputSchema =
  ROUTE_QUERY_SCHEMAS["/api/v1/chain/watchlist-changes"].strict();

export const GetWatchlistChangesOutputSchema = WatchlistChangesArtifactSchema;
