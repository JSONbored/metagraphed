import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { economicsQuery } from "@/lib/metagraphed/queries";

/** Names a netuid the way the chain pages do: its registry name once read,
 * and `SN<netuid>` until then or when the read fails. */
export function useSubnetNames(enabled = true): (netuid: number) => string {
  const { data } = useQuery({ ...economicsQuery({ fields: "identity" }), enabled, retry: 0 });
  return useMemo(() => {
    const names = new Map(
      (data?.data ?? []).map((row) => [row.netuid, row.name ?? `Subnet ${row.netuid}`]),
    );
    return (netuid: number) => names.get(netuid) ?? `SN${netuid}`;
  }, [data]);
}
