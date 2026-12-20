import { expect, it, vi } from "vitest";
import { CopyableCode } from "./copyable-code";

const copy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-copy", () => ({
  useCopy: () => ({ copied: false, copy }),
}));

it.each([false, true])(
  "reports a completed copy only when the clipboard succeeds (%s)",
  async (success) => {
    const onCopied = vi.fn();
    copy.mockResolvedValueOnce(success);
    const element = CopyableCode({ value: "example snippet", onCopied });
    const { children } = element.props as {
      children: [{ props: { onClick: () => Promise<void> } }];
    };
    await children[0].props.onClick();
    expect(copy).toHaveBeenCalledWith("example snippet");
    expect(onCopied.mock.calls).toEqual(success ? [[]] : []);
  },
);
