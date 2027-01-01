import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_PAGE,
  getPreviewUi,
  requestPreview,
  setPreviewPage,
  subscribePreview,
} from "./previewStore";

describe("previewStore", () => {
  it("does not notify when the polled page state is unchanged", () => {
    requestPreview("http://127.0.0.1:1/");
    const page = { ...EMPTY_PAGE, open: true, url: "http://127.0.0.1:1/", title: "T" };
    setPreviewPage(page);
    const listener = vi.fn();
    const off = subscribePreview(listener);
    setPreviewPage({ ...page });
    expect(listener).not.toHaveBeenCalled();
    setPreviewPage({ ...page, loading: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPreviewUi().page.loading).toBe(true);
    off();
  });
});
