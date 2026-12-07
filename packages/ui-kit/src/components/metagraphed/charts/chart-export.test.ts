import { describe, expect, it } from "vitest";
import { candleCsv, chartFilename, lineCsv, stackedCsv } from "./chart-export";

describe("chartFilename", () => {
  it("derives a lower-case, hyphenated stem from the chart's accessible name", () => {
    expect(chartFilename("Daily emission by subnet", "csv")).toBe(
      "daily-emission-by-subnet.csv",
    );
    expect(chartFilename("  SN 19 · price (τ) ", "png")).toBe(
      "sn-19-price.png",
    );
  });

  it("never yields an empty stem", () => {
    expect(chartFilename("τ · τ", "svg")).toBe("chart.svg");
  });
});

describe("csv quoting", () => {
  it("quotes a field holding a comma, quote or newline and leaves the rest bare", () => {
    expect(
      stackedCsv([
        {
          label: "line\nbreak",
          total: 1,
          segments: [{ key: "q", label: 'say "hi"', value: 1 }],
        },
      ]),
    ).toBe('period,total,"say ""hi"""\n"line\nbreak",1,1');
  });
});

describe("lineCsv", () => {
  it("writes each point's UTC instant and raw value under the unit", () => {
    const t = Date.UTC(2026, 11, 1);
    expect(
      lineCsv(
        [
          { t, v: 1234.5 },
          { t: t + 86_400_000, v: 0 },
        ],
        "TAO",
      ),
    ).toBe(
      "time,TAO\n2026-12-01T00:00:00.000Z,1234.5\n2026-12-02T00:00:00.000Z,0",
    );
  });

  it("writes an empty time for a non-finite instant instead of throwing", () => {
    expect(lineCsv([{ t: Number.NaN, v: 1 }], "u")).toBe("time,u\n,1");
  });
});

describe("stackedCsv", () => {
  it("keeps every series as its own column, never collapsing the tail into Other", () => {
    const csv = stackedCsv([
      {
        label: "Dec 1",
        total: 3,
        segments: [
          { key: "a", label: "Alpha", value: 1 },
          { key: "b", label: "Beta", value: 2 },
        ],
      },
      {
        label: "Dec 2",
        total: 5,
        segments: [
          { key: "c", label: "Gamma, Inc", value: 4 },
          { key: "a", label: "Alpha", value: 1 },
        ],
      },
    ]);
    expect(csv).toBe(
      'period,total,Alpha,Beta,"Gamma, Inc"\nDec 1,3,1,2,0\nDec 2,5,1,0,4',
    );
  });
});

describe("candleCsv", () => {
  it("writes the four prices and the volume, leaving an unknown volume empty", () => {
    const t = Date.UTC(2026, 11, 7, 12);
    expect(
      candleCsv([
        { t, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
        {
          t: t + 3_600_000,
          open: 1.5,
          high: 1.5,
          low: 1.5,
          close: 1.5,
          volume: null,
        },
      ]),
    ).toBe(
      "time,open,high,low,close,volume\n" +
        "2026-12-07T12:00:00.000Z,1,2,0.5,1.5,10\n" +
        "2026-12-07T13:00:00.000Z,1.5,1.5,1.5,1.5,",
    );
  });
});
