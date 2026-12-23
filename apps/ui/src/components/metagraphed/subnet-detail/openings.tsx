import type { SubnetOpening } from "@/lib/metagraphed/types";
import { eventExtrinsicHref } from "../chain-detail/chain-detail-logic";
import { Account, Block } from "../subnet-change";

const statusLabel: Record<string, string> = {
  confirmed: "Confirmed from the registration call",
  unresolved: "Registration call not resolved",
  "not-held": "No registration event held",
};

/** The owner each registration of the netuid opened with, newest first. An
 * opening is not a change of owner, so it is listed apart from the changes. */
export function Openings({ openings }: { openings: SubnetOpening[] }) {
  if (openings.length === 0) return null;
  return (
    <section aria-label="Owner at each registration" className="grid gap-2 pb-4">
      <h3 className="font-medium">Owner at each registration</h3>
      <ol>
        {[...openings].reverse().map((opening) => (
          <li
            key={opening.registered_at_block}
            className="grid gap-1 border-t border-rule py-2 text-13 [overflow-wrap:anywhere]"
          >
            <p>
              <Block height={opening.registered_at_block} /> ·{" "}
              <Account ss58={opening.owner_coldkey} />
            </p>
            <p className="text-ink-muted">
              {statusLabel[opening.status] ?? opening.status}
              {opening.reason ? ` · ${opening.reason}` : null}
            </p>
            {opening.request ? (
              <p className="text-11 text-ink-muted">
                <a
                  className="underline underline-offset-2"
                  href={eventExtrinsicHref(opening.request) ?? undefined}
                >
                  Extrinsic {opening.request.block_number}-{opening.request.extrinsic_index}
                </a>
                {opening.request.via.length > 0
                  ? ` · through ${opening.request.via.join(", ")}`
                  : null}
                {opening.request.signer && opening.request.signer !== opening.owner_coldkey ? (
                  <>
                    {" · signed by "}
                    <Account ss58={opening.request.signer} />
                  </>
                ) : null}
              </p>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
