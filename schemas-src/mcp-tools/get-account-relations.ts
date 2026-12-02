// MCP tools `get_account_relations`, `get_admin_actions`.
// Mirror GET /api/v1/accounts/{ss58}/relations and GET /api/v1/admin-actions
// (ADR 0029 phase 5).
//
// DERIVED FROM THE ROUTE, NOT COPIED: the filter and page inputs are the
// routes' own ROUTE_QUERY_SCHEMAS entries, and each output schema IS the
// route's ArtifactSchema, so a field rename is a compile error here rather
// than silent drift between the two surfaces.
import { z } from "zod";
import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { ss58Schema } from "./shared.ts";
import {
  AccountRelationsArtifactSchema,
  AdminActionsArtifactSchema,
} from "../routes/account-relations.ts";

const RouteQuery_accounts_ss58_relations =
  ROUTE_QUERY_SCHEMAS["/api/v1/accounts/{ss58}/relations"];
const RouteQuery_admin_actions = ROUTE_QUERY_SCHEMAS["/api/v1/admin-actions"];

export const GetAccountRelationsInputSchema = z
  .object({
    ss58: ss58Schema(),
    family: RouteQuery_accounts_ss58_relations.shape.family,
    cursor: RouteQuery_accounts_ss58_relations.shape.cursor,
    limit: RouteQuery_accounts_ss58_relations.shape.limit,
  })
  .strict();

export const GetAccountRelationsOutputSchema = AccountRelationsArtifactSchema;

export const GetAdminActionsInputSchema = z
  .object({
    netuid: RouteQuery_admin_actions.shape.netuid,
    cursor: RouteQuery_admin_actions.shape.cursor,
    limit: RouteQuery_admin_actions.shape.limit,
  })
  .strict();

export const GetAdminActionsOutputSchema = AdminActionsArtifactSchema;
