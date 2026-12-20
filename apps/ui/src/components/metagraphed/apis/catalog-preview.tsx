import { useState, useSyncExternalStore } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useNetwork } from "@/hooks/use-api-base";
import { getApiBase, onApiBaseChange } from "@/lib/metagraphed/config";
import type { ApiResult } from "@/lib/metagraphed/client";
import { validatorHistoryQuery } from "@/lib/metagraphed/queries";
import {
  previewFields,
  previewGroups,
  previewPath,
  readPreview,
} from "@/lib/metagraphed/catalog-preview";
import { ErrorState } from "../states";

const labels: Record<string, string> = {
  ref: "Block number or hash",
  hotkey: "Validator hotkey (SS58)",
  ss58: "Account (SS58)",
  h160: "EVM address (0x)",
  netuid: "Subnet ID",
  uid: "Neuron UID",
  date: "UTC date",
  surface_id: "Surface ID",
  crowdloan_id: "Crowdloan ID",
  slug: "Adapter slug",
  tag: "Domain tag",
};

const control = "mg-focus-ring min-h-11 min-w-0 rounded border border-rule-strong px-2";
const PREVIEW_SIZE = 12000;

function Result({ query }: { query: UseQueryResult<ApiResult<unknown>> }) {
  if (query.isError) {
    return (
      <ErrorState error={query.error} onRetry={() => void query.refetch()} context="API preview" />
    );
  }
  if (query.isPending) return <p role="status">Loading preview…</p>;
  const { data, meta, url } = query.data;
  const json = JSON.stringify({ data, meta }, null, 2);
  return (
    <div className="grid min-w-0 gap-2">
      <a className="break-all underline" href={url}>
        Open full response for this request
      </a>
      {json.length > PREVIEW_SIZE ? <p>Showing the first 12,000 characters.</p> : null}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all" tabIndex={0}>
        {json.slice(0, PREVIEW_SIZE)}
      </pre>
    </div>
  );
}

const manual = { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false };

function ValidatorPreview({ hotkey }: { hotkey: string }) {
  const query = useQuery({ ...validatorHistoryQuery(hotkey, "30d"), ...manual });
  return <Result query={query} />;
}

function DataPreview({ path, scope }: { path: string; scope: string }) {
  const query = useQuery({
    ...manual,
    queryKey: ["metagraphed", "preview", scope, path],
    queryFn: ({ signal }) => readPreview(path, signal),
    gcTime: 0,
  });
  return <Result query={query} />;
}

function PreviewForm({ scope }: { scope: string }) {
  const [template, setTemplate] = useState(previewGroups.Accounts["Top holders"]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [submission, setSubmission] = useState(0);
  const submitted = submission > 0;
  const path = previewPath(template, values);
  return (
    <div className="grid min-w-0 gap-3 pb-4 text-13">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          setSubmission((previous) => previous + 1);
        }}
      >
        <div className="grid min-w-0 gap-1">
          <label htmlFor="preview-dataset">Dataset</label>
          <select
            id="preview-dataset"
            className={control}
            value={template}
            onChange={(event) => {
              setSubmission(0);
              setTemplate(event.target.value);
            }}
          >
            {Object.entries(previewGroups).map(([group, entries]) => (
              <optgroup key={group} label={group}>
                {Object.entries(entries).map(([name, route]) => (
                  <option key={route} value={route}>
                    {name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        {previewFields(template).map((field) => (
          <label key={field} className="grid min-w-0 gap-1">
            {labels[field]}
            <input
              className={control}
              type={field === "date" ? "date" : "text"}
              value={values[field] ?? ""}
              onChange={(event) => {
                setSubmission(0);
                setValues({ ...values, [field]: event.target.value });
              }}
              required
            />
          </label>
        ))}
        <button type="submit" className={control}>
          Preview data
        </button>
      </form>
      <code className="break-all">GET {path ?? template}</code>
      {submitted && !path ? <p role="alert">Check the identifiers or date and try again.</p> : null}
      {submitted && path ? (
        template === previewGroups.Accounts["Validator history"] ? (
          <ValidatorPreview key={submission} hotkey={values.hotkey!.trim()} />
        ) : (
          <DataPreview key={submission} path={path} scope={scope} />
        )
      ) : null}
    </div>
  );
}

export default function CatalogPreview() {
  const { network } = useNetwork();
  const base = useSyncExternalStore(onApiBaseChange, getApiBase, getApiBase);
  const scope = `${base}/${network.id}`;
  return <PreviewForm key={scope} scope={scope} />;
}
