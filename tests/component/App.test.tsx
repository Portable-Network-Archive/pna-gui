import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DragDropEvent } from "@tauri-apps/api/webviewWindow";
import { Theme } from "@radix-ui/themes";
import App from "../../src/App";
import type {
  ArchiveEntry,
  ArchiveRecent,
  ArchiveSummary,
  OpenArchiveResult,
} from "../../src/features/archive/types";
import type { JobSnapshot } from "../../src/features/jobs/api";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  checkForUpdate: vi.fn(),
  getMatches: vi.fn(),
  openDialog: vi.fn(),
  saveDialog: vi.fn(),
  dragHandler: undefined as ((event: DragDropEvent) => void) | undefined,
  dragHandlers: [] as Array<(event: DragDropEvent) => void>,
  menuHandler: undefined as
    | ((event: { payload: "extract" | "create" }) => void)
    | undefined,
  updateHandler: undefined as (() => void) | undefined,
  openedHandler: undefined as (() => void) | undefined,
  openedPaths: [] as string[],
  jobHandlers: [] as Array<(event: { payload: JobSnapshot }) => void>,
  setZoom: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: bridge.setZoom }),
}));
vi.mock("@tauri-apps/plugin-cli", () => ({ getMatches: bridge.getMatches }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: bridge.openDialog,
  save: bridge.saveDialog,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    onDragDropEvent: async (handler: (event: DragDropEvent) => void) => {
      bridge.dragHandler = handler;
      bridge.dragHandlers.push(handler);
      return () => {
        bridge.dragHandlers = bridge.dragHandlers.filter(
          (registered) => registered !== handler,
        );
      };
    },
    listen: async <T,>(
      event: string,
      handler: (event: { payload: T }) => void,
    ) => {
      if (event === "open-archives") {
        bridge.openedHandler = handler as () => void;
        return () => {
          if (bridge.openedHandler === handler)
            bridge.openedHandler = undefined;
        };
      }
      if (event === "tauri://update")
        bridge.updateHandler = handler as () => void;
      if (event === "switch_tab")
        bridge.menuHandler = handler as typeof bridge.menuHandler;
      if (event === "job-update") {
        const jobHandler = handler as (event: { payload: JobSnapshot }) => void;
        bridge.jobHandlers.push(jobHandler);
        return () => {
          bridge.jobHandlers = bridge.jobHandlers.filter(
            (registered) => registered !== jobHandler,
          );
        };
      }
      return () => undefined;
    },
  }),
}));

const recent: ArchiveRecent = {
  path: "/tmp/demo.pna",
  displayName: "demo.pna",
  entryCount: 2,
  storedBytes: 2048,
  lastOpenedAt: 1_700_000_000,
};

const summary: ArchiveSummary = {
  handle: "archive-1",
  path: recent.path,
  displayName: recent.displayName,
  entryCount: 2,
  originalBytes: 4096,
  storedBytes: 2048,
  compressionMethods: ["Zstandard"],
  encryptionMethods: ["None"],
  solid: false,
  fileModifiedAt: 1_700_000_000,
};

const directory: ArchiveEntry = {
  id: "entry-src",
  parentId: null,
  path: "src",
  name: "src",
  kind: "directory",
  originalBytes: null,
  storedBytes: null,
  compression: null,
  encryption: null,
  modifiedAt: null,
  hasChildren: true,
};

function setLanguages(...languages: string[]) {
  Object.defineProperty(navigator, "languages", {
    configurable: true,
    value: languages,
  });
  Object.defineProperty(navigator, "language", {
    configurable: true,
    value: languages[0] ?? "en-US",
  });
}

function installInvokeHandler(options?: {
  recentItems?: ArchiveRecent[];
  openError?: unknown;
  openDelay?: Promise<void>;
  openResults?: Record<string, OpenArchiveResult>;
  searchItems?: ArchiveEntry[];
  rootItems?: ArchiveEntry[];
  bootstrapDelayMs?: number;
}) {
  bridge.invoke.mockImplementation(
    async (command: string, args?: Record<string, unknown>) => {
      switch (command) {
        case "take_opened_archives":
          return bridge.openedPaths.splice(0);
        case "app_bootstrap":
          if (options?.bootstrapDelayMs) {
            await new Promise((resolve) =>
              setTimeout(resolve, options.bootstrapDelayMs),
            );
          }
          return {
            productName: "Portable Network Archive",
            recent: options?.recentItems ?? [],
          };
        case "update_check":
          return bridge.checkForUpdate();
        case "update_install":
          return undefined;
        case "recent_remove":
          return [];
        case "archive_open":
          await options?.openDelay;
          if (options?.openError) throw options.openError;
          if (
            typeof args?.path === "string" &&
            options?.openResults?.[args.path]
          )
            return options.openResults[args.path];
          return { handle: summary.handle, summary };
        case "archive_output_exists":
          return false;
        case "archive_close":
          return undefined;
        case "archive_children":
          return {
            items: args?.parentEntryId
              ? []
              : (options?.rootItems ?? [directory]),
            nextCursor: null,
            totalCount: args?.parentEntryId
              ? 0
              : (options?.rootItems?.length ?? 1),
          };
        case "archive_search":
          return {
            items: options?.searchItems ?? [],
            nextCursor: null,
            totalCount: options?.searchItems?.length ?? 0,
          };
        case "archive_entry_details":
          return {
            entry:
              options?.rootItems?.find((entry) => entry.id === args?.entryId) ??
              directory,
            createdAt: null,
            accessedAt: null,
            permission: null,
            owner: null,
            group: null,
            xattrCount: 0,
          };
        case "job_start_extract":
          return { id: "job-restore", kind: "extract", status: "queued" };
        case "job_start_append":
          return { id: "job-append", kind: "append", status: "queued" };
        case "job_start_delete_entries":
          return { id: "job-delete", kind: "delete", status: "queued" };
        case "job_start_rename_entry":
          return { id: "job-rename", kind: "rename", status: "queued" };
        case "job_start_split":
          return { id: "job-split", kind: "split", status: "queued" };
        case "job_start_concat":
          return { id: "job-concat", kind: "concat", status: "queued" };
        case "job_start_sort":
          return { id: "job-sort", kind: "sort", status: "queued" };
        case "job_start_strip_metadata":
          return { id: "job-strip", kind: "strip", status: "queued" };
        case "job_start_migrate":
          return { id: "job-migrate", kind: "migrate", status: "queued" };
        case "job_start_verify":
          return { id: "job-verify", kind: "verify", status: "queued" };
        case "job_start_compare":
          return { id: "job-compare", kind: "compare", status: "queued" };
        case "comparison_page":
          return { items: [], nextCursor: null, totalCount: 0 };
        case "job_list":
          return [];
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    },
  );
}

async function renderHome(recentItems: ArchiveRecent[] = []) {
  installInvokeHandler({ recentItems });
  renderApp();
  await screen.findByRole("heading", { name: "Recent archives" });
  // The heading renders before the async bootstrap fetch resolves, so wait
  // for the fetched list itself before callers query it synchronously.
  if (recentItems.length > 0) {
    await screen.findByText(recentItems[0].displayName);
  }
}

function renderApp(reactStrictMode = false) {
  return render(
    <Theme appearance="light" accentColor="blue" grayColor="slate">
      <App />
    </Theme>,
    { reactStrictMode },
  );
}

async function openRecentArchive() {
  await renderHome([recent]);
  await userEvent.click(
    await screen.findByRole("button", {
      name: /^demo\.pna \/tmp\/demo\.pna$/,
    }),
  );
  await screen.findByRole("button", { name: "Open another archive" });
}

describe("application shell", () => {
  beforeEach(() => {
    setLanguages("en-US");
    bridge.invoke.mockReset();
    bridge.openedPaths = [];
    bridge.openedHandler = undefined;
    bridge.checkForUpdate.mockReset().mockResolvedValue(null);
    bridge.getMatches
      .mockReset()
      .mockResolvedValue({ args: { source: { value: null } } });
    bridge.openDialog.mockReset().mockResolvedValue(null);
    bridge.saveDialog.mockReset().mockResolvedValue(null);
    bridge.dragHandler = undefined;
    bridge.dragHandlers = [];
    bridge.menuHandler = undefined;
    bridge.jobHandlers = [];
    bridge.updateHandler = undefined;
    bridge.setZoom.mockReset().mockResolvedValue(undefined);
    document.documentElement.lang = "en";
  });

  it("[UI-VERIFY-BROWSER-ENTRY] starts factual verification from the archive toolbar", async () => {
    await openRecentArchive();
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));
    const dialog = screen.getByRole("dialog", { name: "Verify archive" });
    expect(dialog).toHaveTextContent("demo.pna");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start verification" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_verify", {
      request: {
        archivePath: recent.path,
        password: null,
        mode: "quick",
      },
    });
  });

  it("[UI-FINDER-COLD-OPEN] opens a cold Finder request once and waits for a choice before switching to the next archive", async () => {
    bridge.openedPaths = ["/tmp/demo.pna", "/tmp/another.pna"];
    installInvokeHandler({});
    renderApp(true);
    await screen.findByRole("button", { name: "Open another archive" });
    const message = await screen.findByText(/Open from Finder.*another.pna/);
    expect(
      bridge.invoke.mock.calls.filter(([c]) => c === "archive_open"),
    ).toHaveLength(1);
    const notice = within(message.parentElement!);
    await userEvent.click(notice.getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith("archive_open", {
        path: "/tmp/another.pna",
        password: undefined,
      }),
    );
    expect(screen.queryByText(/Open from Finder/)).not.toBeInTheDocument();
  });

  it("[UI-FINDER-DEFER-OPEN] leaves an active creation form alone when Finder requests another archive", async () => {
    await renderHome();
    await userEvent.click(
      screen.getByRole("button", { name: /Create new archive/ }),
    );
    await waitFor(() => expect(bridge.openedHandler).toBeDefined());
    bridge.openedPaths = ["/tmp/later.pna"];
    act(() => bridge.openedHandler?.());
    const message = await screen.findByText(/Open from Finder.*later.pna/);
    const notice = within(message.parentElement!);
    expect(notice.getByRole("button", { name: "Open" })).toBeDisabled();
    expect(bridge.invoke.mock.calls.some(([c]) => c === "archive_open")).toBe(
      false,
    );
    await userEvent.click(notice.getByRole("button", { name: "Skip" }));
    expect(screen.queryByText(/Open from Finder/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Home" })).toBeVisible();
  });

  it("[UI-FINDER-BUSY-OPEN] keeps busy commands from switching views or reopening the pending document", async () => {
    let release!: () => void;
    installInvokeHandler({
      openDelay: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    bridge.openedPaths = [recent.path];
    renderApp();
    await screen.findByText("Preparing the archive index.");
    bridge.openedPaths = [recent.path];
    act(() => {
      bridge.openedHandler?.();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "n", metaKey: true }),
      );
      bridge.menuHandler?.({ payload: "create" });
    });
    await waitFor(() => expect(bridge.openedPaths).toHaveLength(0));
    expect(
      screen.queryByRole("button", { name: "Back to Home" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Open from Finder/)).not.toBeInTheDocument();
    act(release);
    await screen.findByRole("button", { name: "Open another archive" });
    expect(screen.queryByText(/Open from Finder/)).not.toBeInTheDocument();
    expect(
      bridge.invoke.mock.calls.filter(([c]) => c === "archive_open"),
    ).toHaveLength(1);
  });

  it("[UI-FINDER-PICKER-OPEN] honors the foreground file picker before an incoming Finder request", async () => {
    let choose!: (path: string) => void;
    bridge.openDialog.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          choose = resolve;
        }),
    );
    await renderHome();
    await userEvent.click(
      screen.getByRole("button", { name: /Open archive Open an existing/ }),
    );
    await waitFor(() => expect(bridge.openedHandler).toBeDefined());
    bridge.openedPaths = ["/tmp/finder.pna"];
    act(() => bridge.openedHandler?.());
    await screen.findByText(/Open from Finder.*finder.pna/);
    expect(
      bridge.invoke.mock.calls.filter(([c]) => c === "archive_open"),
    ).toHaveLength(0);
    act(() => choose(recent.path));
    await screen.findByRole("button", { name: "Open another archive" });
    expect(bridge.invoke).toHaveBeenCalledWith("archive_open", {
      path: recent.path,
      password: undefined,
    });
    expect(screen.getByText(/Open from Finder.*finder.pna/)).toBeVisible();
  });

  it("[UI-COMPARE-HOME-ENTRY] exposes explicit A/B comparison without a previous-version shortcut", async () => {
    await renderHome();
    const main = within(screen.getByRole("main"));
    expect(
      main.getByRole("button", { name: /Create new archive/ }),
    ).toBeVisible();
    expect(
      main.getByRole("button", {
        name: "Open archive Open an existing .pna archive and browse its contents",
      }),
    ).toBeVisible();
    expect(
      main.queryByRole("button", { name: /Compare archives/ }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(screen.getByRole("banner")).getByRole("button", {
        name: "Compare archives",
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Compare archives" }),
    ).toBeVisible();
    expect(screen.getByText("A — Baseline")).toBeVisible();
    expect(screen.getByText("B — Comparison")).toBeVisible();
    expect(screen.queryByText(/previous/i)).not.toBeInTheDocument();
  });

  it("[UI-COMPARE-BROWSER-ENTRY] carries the open archive into explicit source A", async () => {
    await openRecentArchive();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Compare archives" }),
    );
    expect(
      screen.getByRole("heading", { name: "Compare archives" }),
    ).toBeVisible();
    expect(screen.getByText(recent.path)).toBeVisible();
    expect(screen.getByText("B — Comparison")).toBeVisible();
  });

  it("[UI-VERIFY-NONINTERRUPTIVE-COMPLETE] retains a completed result without stealing focus", async () => {
    await openRecentArchive();
    const completedVerification: JobSnapshot = {
      id: "job-verify-1",
      kind: "verify",
      status: "succeeded",
      phase: "completed",
      currentItem: null,
      completedUnits: 2,
      totalUnits: 2,
      outputPath: null,
      error: null,
      errorCode: null,
      warnings: [],
      verificationReport: {
        archivePath: recent.path,
        sourceSize: 2048,
        sourceModifiedAt: 1_700_000_000,
        sourceSha256:
          "f1a5a48b3b1f91208b982163be46f3a865f157989a4a195c6806144c4f8f23ac",
        completedAt: 1_700_000_010,
        mode: "quick",
        conclusion: "passed",
        encrypted: false,
        solid: false,
        entriesChecked: 2,
        filesChecked: 0,
        bytesChecked: 0,
        failedChecks: 0,
        notCheckedChecks: 1,
        checksOmitted: 0,
        checks: [],
      },
    };

    act(() =>
      bridge.jobHandlers.forEach((handler) =>
        handler({ payload: completedVerification }),
      ),
    );

    expect(
      screen.queryByRole("dialog", { name: "Verification results" }),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "View results" }),
    ).toBeVisible();
  });

  it("[UI-HOME-EMPTY] renders the empty English home state", async () => {
    await renderHome();
    expect(screen.getByText("No recent archives")).toBeVisible();
    const navigation = screen.getByLabelText("Navigation");
    expect(within(navigation).getByText("Recent")).toBeVisible();
    expect(within(navigation).getByText("0")).toBeVisible();
    expect(
      screen.getByText("Select an archive in the list to see its information."),
    ).toBeVisible();
  });

  it("[UI-LOC-LIVE] follows a runtime environment language change", async () => {
    await renderHome();
    setLanguages("ja-JP");
    act(() => window.dispatchEvent(new Event("languagechange")));
    expect(
      await screen.findByRole("heading", { name: "最近のアーカイブ" }),
    ).toBeVisible();
    expect(document.documentElement.lang).toBe("ja");
  });

  it("[UI-HOME-RECENT] selects, inspects, and removes a recent archive", async () => {
    await renderHome([recent]);
    const row = screen.getByRole("row", { name: /demo\.pna/ });
    await userEvent.click(row);
    const inspector = screen.getByLabelText("Selected archive");
    expect(within(inspector).getByText("demo.pna")).toBeVisible();
    await userEvent.click(
      within(inspector).getByRole("button", { name: "Remove from Recents" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("recent_remove", {
      path: recent.path,
    });
  });

  it("[UI-RECENT-REMOVE-SINGLE-FLIGHT] issues one removal while the first request is pending", async () => {
    await renderHome([recent]);
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    let resolveRemoval!: (items: ArchiveRecent[]) => void;
    bridge.invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "recent_remove") {
          return new Promise((resolve) => {
            resolveRemoval = resolve;
          });
        }
        return originalInvoke(command, args);
      },
    );
    await userEvent.click(screen.getByRole("row", { name: /demo\.pna/ }));
    const remove = within(screen.getByLabelText("Selected archive")).getByRole(
      "button",
      { name: "Remove from Recents" },
    );

    await userEvent.dblClick(remove);

    expect(
      bridge.invoke.mock.calls.filter(
        ([command]) => command === "recent_remove",
      ),
    ).toHaveLength(1);
    await act(async () => resolveRemoval([]));
  });

  it("[UI-PICKER-OPEN-ERROR] presents a native picker failure without exposing raw text by default", async () => {
    await renderHome([recent]);
    bridge.openDialog.mockRejectedValueOnce(
      new Error("archive picker unavailable"),
    );

    await userEvent.click(
      screen.getAllByRole("button", { name: /Open archive/ })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The operation could not be completed.");
    expect(
      within(alert).getByText("archive picker unavailable"),
    ).not.toBeVisible();
    await userEvent.click(within(alert).getByText("Technical details"));
    expect(within(alert).getByText("archive picker unavailable")).toBeVisible();
  });

  it("[UI-CLI-ARGUMENT-ERROR] reports startup argument bridge failure without exposing raw text by default", async () => {
    bridge.getMatches.mockRejectedValueOnce(
      new Error("command line bridge unavailable"),
    );

    await renderHome();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The operation could not be completed.");
    expect(
      within(alert).getByText("command line bridge unavailable"),
    ).not.toBeVisible();
    await userEvent.click(within(alert).getByText("Technical details"));
    expect(
      within(alert).getByText("command line bridge unavailable"),
    ).toBeVisible();
  });

  it("[UI-UX-HOME-ROW-KEYBOARD] opens a recent archive from its single primary keyboard stop", async () => {
    await renderHome([recent]);
    const row = screen.getByRole("row", { name: /demo\.pna/ });
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    within(row)
      .getByRole("button", { name: /demo\.pna/ })
      .focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByTestId("archive-browser")).toBeVisible();
  });

  it("[UI-BROWSER-TREE] renders a bounded folder icon, visible tree label, and null metadata", async () => {
    await openRecentArchive();
    const tree = screen.getByLabelText("Archive tree");
    const folderButton = await within(tree).findByRole("button", {
      name: "src",
    });
    const icon = folderButton.querySelector("svg");
    expect(folderButton).toHaveTextContent("src");
    expect(icon).toHaveAttribute("width", "16");
    expect(icon).toHaveAttribute("height", "16");

    const row = await screen.findByRole("row", { name: /src Folder/ });
    expect(row).not.toHaveTextContent("NaN");
    expect(row).not.toHaveTextContent("1970");
    expect(within(row).getAllByText("—")).toHaveLength(5);
  });

  it.each([
    ["button", "Clear selection"],
    ["checkbox", "Select src"],
  ])(
    "clears the inspector when the %s removes the last selection",
    async (role, name) => {
      await openRecentArchive();
      await userEvent.click(
        await screen.findByRole("row", { name: /src Folder/ }),
      );
      expect(await screen.findByText("Selected item")).toBeVisible();
      await userEvent.click(screen.getByRole(role, { name }));
      expect(screen.getByText("0 selected")).toBeVisible();
      expect(screen.queryByText("Selected item")).not.toBeInTheDocument();
      expect(screen.getByText("Archive information")).toBeVisible();
    },
  );

  it("inspects the remaining selection after unchecking a row", async () => {
    await renderHome([recent]);
    installInvokeHandler({
      rootItems: [
        directory,
        { ...directory, id: "docs", name: "docs", path: "docs" },
      ],
    });
    await userEvent.click(
      screen.getByRole("button", { name: /^demo\.pna \/tmp\/demo\.pna$/ }),
    );
    const src = await screen.findByRole("checkbox", { name: "Select src" });
    await userEvent.click(src);
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select docs" }),
    );
    await userEvent.click(src);
    expect(screen.getByText("1 selected")).toBeVisible();
    expect(screen.getByText("docs", { selector: "strong" })).toBeVisible();
  });

  it("keeps the latest selected file preview when an older response finishes last", async () => {
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    const files: ArchiveEntry[] = ["a", "b"].map((name) => ({
      ...directory,
      id: name,
      name: `${name}.txt`,
      path: `${name}.txt`,
      kind: "file",
      hasChildren: false,
    }));
    let finishOldPreview!: (value: unknown) => void;
    const oldPreview = new Promise((resolve) => {
      finishOldPreview = resolve;
    });
    bridge.invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_children")
          return Promise.resolve({
            items: files,
            nextCursor: null,
            totalCount: 2,
          });
        if (command === "archive_entry_details")
          return Promise.resolve({
            entry: files.find((file) => file.id === args?.entryId),
            xattrCount: 0,
          });
        if (command === "archive_preview")
          return args?.entryId === "a"
            ? oldPreview
            : Promise.resolve({
                kind: "text",
                text: "B contents",
                byteCount: 10,
                truncated: false,
              });
        return originalInvoke(command, args);
      },
    );
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    await userEvent.click(
      await screen.findByRole("row", { name: /a.txt File/ }),
    );
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith(
        "archive_preview",
        expect.objectContaining({ entryId: "a" }),
      ),
    );
    await userEvent.click(screen.getByRole("row", { name: /b.txt File/ }));
    expect(await screen.findByTestId("archive-preview")).toHaveTextContent(
      "B contents",
    );
    await act(async () => {
      finishOldPreview({
        kind: "text",
        text: "A contents",
        byteCount: 10,
        truncated: false,
      });
    });
    expect(screen.getByTestId("archive-preview")).toHaveTextContent(
      "B contents",
    );
    expect(
      within(screen.getByLabelText("Inspector")).getByText("b.txt", {
        selector: "strong",
      }),
    ).toBeVisible();
  });

  it.each(["success", "failure"])(
    "ignores a late %s from another folder page",
    async (outcome) => {
      installInvokeHandler({ recentItems: [recent] });
      const originalInvoke = bridge.invoke.getMockImplementation()!;
      const pending = Promise.withResolvers<unknown>();
      const newFolder = Promise.withResolvers<unknown>();
      bridge.invoke.mockImplementation((command, args) => {
        if (command === "archive_children" && !args.filter) {
          if (args.parentEntryId) return newFolder.promise;
          if (args.cursor) return pending.promise;
          return Promise.resolve({
            items: [directory],
            totalCount: 2,
            nextCursor: "1",
          });
        }
        return originalInvoke(command, args);
      });
      renderApp();
      await userEvent.click(
        await screen.findByRole("button", {
          name: /^demo\.pna \/tmp\/demo\.pna$/,
        }),
      );
      await userEvent.click(
        await screen.findByRole("button", { name: "Load more" }),
      );
      await userEvent.click(
        within(screen.getByLabelText("Archive tree")).getByRole("button", {
          name: "src",
        }),
      );
      expect(
        screen.queryByRole("checkbox", { name: "Select src" }),
      ).not.toBeInTheDocument();
      await act(async () => {
        if (outcome === "failure") pending.reject(new Error("old page error"));
        else
          pending.resolve({
            items: [directory],
            totalCount: 2,
            nextCursor: "1",
          });
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Load more" }),
      ).not.toBeInTheDocument();
      await act(async () => newFolder.reject(new Error("current page error")));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(
        screen.queryByRole("checkbox", { name: "Select src" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("This folder is empty"),
      ).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(
        await screen.findByRole("button", { name: "Load more" }),
      ).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it.each([
    ["query", "success"],
    ["query", "failure"],
    ["sort", "success"],
    ["sort", "failure"],
  ])(
    "keeps the completed %s view after the previous page returns a late %s",
    async (change, outcome) => {
      installInvokeHandler({ recentItems: [recent] });
      const originalInvoke = bridge.invoke.getMockImplementation()!;
      const pending = Promise.withResolvers<unknown>();
      const oldRow = { ...directory, name: "old", path: "old" };
      const newRow = { ...directory, id: "new", name: "new", path: "new" };
      bridge.invoke.mockImplementation((command, args) => {
        if (command !== "archive_search") return originalInvoke(command, args);
        if (args.cursor) return pending.promise;
        const current =
          args.query === "after" || args.sort?.direction === "desc";
        return Promise.resolve({
          items: [current ? newRow : oldRow],
          totalCount: current ? 1 : 2,
          nextCursor: current ? null : "1",
        });
      });
      renderApp();
      await userEvent.click(
        await screen.findByRole("button", {
          name: /^demo\.pna \/tmp\/demo\.pna$/,
        }),
      );
      const search = await screen.findByRole("textbox", {
        name: "Search archive",
      });
      await userEvent.type(search, "before{Enter}");
      await userEvent.click(
        await screen.findByRole("button", { name: "Load more" }),
      );
      if (change === "query") {
        await userEvent.clear(search);
        await userEvent.type(search, "after{Enter}");
      } else {
        await userEvent.click(screen.getByRole("button", { name: /^Name/ }));
      }
      expect(
        await screen.findByRole("checkbox", { name: "Select new" }),
      ).toBeVisible();
      await act(async () => {
        if (outcome === "failure") pending.reject(new Error("stale page"));
        else
          pending.resolve({ items: [oldRow], totalCount: 3, nextCursor: "2" });
      });
      expect(
        screen.getByRole("checkbox", { name: "Select new" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("checkbox", { name: "Select old" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Load more" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("loads the folder tree beyond the first API page", async () => {
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    const folders = Array.from({ length: 201 }, (_, index) => ({
      ...directory,
      id: `folder-${index}`,
      name: `folder-${index}`,
      path: `folder-${index}`,
    }));
    bridge.invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_children")
          return Promise.resolve({
            items: args?.cursor ? folders.slice(200) : folders.slice(0, 200),
            nextCursor: args?.cursor ? null : "200",
            totalCount: 201,
          });
        return originalInvoke(command, args);
      },
    );
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const tree = await screen.findByLabelText("Archive tree");
    await userEvent.click(
      await within(tree).findByRole("button", { name: "Load more folders" }),
    );
    expect(
      await within(tree).findByRole("button", { name: "folder-200" }),
    ).toBeVisible();
    expect(
      within(tree).queryByRole("button", { name: "Load more folders" }),
    ).not.toBeInTheDocument();
    expect(bridge.invoke).toHaveBeenCalledWith(
      "archive_children",
      expect.objectContaining({ cursor: "200", limit: 200 }),
    );
  });

  it("[UI-SESSION-CLOSE-ERROR] returns home and preserves a close failure as collapsed technical evidence", async () => {
    await openRecentArchive();
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_close")
          return Promise.reject(new Error("archive handle close failed"));
        return originalInvoke(command, args);
      },
    );

    await userEvent.click(screen.getByTestId("archive-home"));

    expect(
      await screen.findByRole("heading", { name: "Recent archives" }),
    ).toBeVisible();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The operation could not be completed.");
    expect(
      within(alert).getByText("archive handle close failed"),
    ).not.toBeVisible();
    await userEvent.click(within(alert).getByText("Technical details"));
    expect(
      within(alert).getByText("archive handle close failed"),
    ).toBeVisible();
  });

  it("[UI-UPDATE-APPEND-FLOW] adds selected files to the open archive as a background job", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    bridge.openDialog.mockResolvedValueOnce(["/tmp/new.txt"]);

    await userEvent.click(screen.getByRole("button", { name: "Add files" }));
    expect(
      await screen.findByRole("dialog", { name: "Add to archive" }),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Choose files" }));
    bridge.saveDialog.mockResolvedValueOnce(null);
    await userEvent.click(
      screen.getByRole("button", { name: "Add to Archive" }),
    );
    expect(
      bridge.invoke.mock.calls.some(
        ([command]) => command === "job_start_append",
      ),
    ).toBe(false);
    expect(
      screen.getByRole("dialog", { name: "Add to archive" }),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Add to Archive" }),
    );

    expect(bridge.invoke).toHaveBeenCalledWith("job_start_append", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/demo-edited.pna",
        sources: ["/tmp/new.txt"],
        options: {
          solid: false,
          compression: "zstd",
          encryption: "none",
          password: null,
          preservePermissions: true,
          reproducible: false,
        },
      },
    });
  });

  it("[UI-PICKER-APPEND-ERROR] reports a file picker failure inside the append dialog", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    bridge.openDialog.mockRejectedValueOnce(
      new Error("file picker unavailable"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Add files" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Add to archive",
    });

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose files" }),
    );

    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "The operation could not be completed.",
    );
    expect(
      within(dialog).getByText("file picker unavailable"),
    ).not.toBeVisible();
  });

  it("[UI-UPDATE-APPEND-ERROR-RECOVERY] retains selected sources when job submission fails", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    bridge.openDialog.mockResolvedValueOnce(["/tmp/new.txt"]);
    await userEvent.click(screen.getByRole("button", { name: "Add files" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Add to archive",
    });
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose files" }),
    );
    bridge.invoke.mockRejectedValueOnce(new Error("job queue is unavailable"));

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Add to Archive" }),
    );

    expect(
      screen.getByRole("dialog", { name: "Add to archive" }),
    ).toBeVisible();
    expect(within(dialog).getByText("/tmp/new.txt")).toBeVisible();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "The operation could not be completed.",
    );
  });

  it("[UI-UPDATE-RENAME-FLOW] resets cancelled overwrite choices and rejects an existing copy before queuing", async () => {
    const user = userEvent.setup();
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await renderHome([recent]);
    const other = {
      ...directory,
      id: "entry-other",
      name: "other",
      path: "other",
    };
    installInvokeHandler({
      recentItems: [recent],
      rootItems: [directory, other],
    });
    await user.click(
      screen.getByRole("button", { name: /^demo\.pna \/tmp\/demo\.pna$/ }),
    );
    await user.click(await screen.findByRole("row", { name: /src Folder/ }));
    await user.keyboard("{Control>}");
    await user.click(screen.getByRole("row", { name: /other Folder/ }));
    await user.click(screen.getByRole("row", { name: /other Folder/ }));
    await user.keyboard("{/Control}");
    const openRename = async () => {
      await user.click(screen.getByRole("button", { name: "More" }));
      await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    };
    await openRename();
    const renameDialog = screen.getByRole("dialog", {
      name: "Rename archive item",
    });
    expect(renameDialog).toHaveAccessibleDescription("src");

    await user.selectOptions(
      screen.getByLabelText("Save edited archive"),
      "overwrite",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await openRename();
    expect(screen.getByLabelText("Save edited archive")).toHaveValue("copy");
    const input = screen.getByRole("textbox", { name: "New name" });
    await user.clear(input);
    await user.type(input, "manual");
    bridge.invoke.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("button", { name: "Rename Item" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That filename already exists",
    );
    expect(bridge.invoke).not.toHaveBeenCalledWith(
      "job_start_rename_entry",
      expect.anything(),
    );
    expect(input).toHaveValue("manual");
    bridge.saveDialog.mockResolvedValue("/tmp/another-name");
    await user.click(screen.getByRole("button", { name: "Rename Item" }));
    expect(bridge.invoke).toHaveBeenCalledWith("archive_output_exists", {
      path: "/tmp/another-name.pna",
    });
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_rename_entry", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/another-name.pna",
        sourcePath: "src",
        destinationPath: "manual",
        password: null,
      },
    });
  });

  it("[UI-UPDATE-RENAME-ENCRYPTED] requires, forwards, and clears the encrypted solid archive password", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    const encryptedSummary: ArchiveSummary = {
      ...summary,
      solid: true,
      encryptionMethods: ["AES"],
    };
    installInvokeHandler({
      recentItems: [recent],
      openResults: {
        [recent.path]: {
          handle: encryptedSummary.handle,
          summary: encryptedSummary,
        },
      },
    });
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    await userEvent.click(
      await screen.findByRole("row", { name: /src Folder/ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    let dialog = screen.getByRole("dialog", { name: "Rename archive item" });
    const rename = within(dialog).getByRole("button", { name: "Rename Item" });
    expect(rename).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Password"), "secret");
    await userEvent.click(rename);
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_rename_entry", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/demo-edited.pna",
        sourcePath: "src",
        destinationPath: "src",
        password: "secret",
      },
    });

    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    dialog = screen.getByRole("dialog", { name: "Rename archive item" });
    expect(within(dialog).getByLabelText("Password")).toHaveValue("");
    expect(
      within(dialog).getByRole("button", { name: "Rename Item" }),
    ).toBeDisabled();
  });

  it("[UI-UX-RENAME-VALIDATION] distinguishes an empty name from a path separator", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    await userEvent.click(
      await screen.findByRole("row", { name: /src Folder/ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const dialog = screen.getByRole("dialog", {
      name: "Rename archive item",
    });
    const input = within(dialog).getByRole("textbox", { name: "New name" });

    await userEvent.clear(input);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Enter a name.");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Enter a name.",
    );

    await userEvent.type(input, "nested/name");
    expect(input).toHaveAccessibleDescription("A name cannot contain / or \\.");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "A name cannot contain / or \\.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Rename Item" }),
    ).toBeDisabled();
  });

  it("[UI-UPDATE-DELETE-CONFIRMATION] confirms the exact selected archive path", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    await userEvent.click(
      await screen.findByRole("row", { name: /src Folder/ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete from archive?",
    });
    expect(within(dialog).getByText("src")).toBeVisible();
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Save edited archive"),
      "overwrite",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Delete from Archive" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_delete_entries", {
      request: {
        archivePath: recent.path,
        outputPath: null,
        entries: ["src"],
        password: null,
      },
    });
  });

  it("[UI-UPDATE-DELETE-ERROR-RECOVERY] keeps the destructive scope visible when job submission fails", async () => {
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await openRecentArchive();
    await userEvent.click(
      await screen.findByRole("row", { name: /src Folder/ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    bridge.invoke.mockRejectedValueOnce(
      new Error("job storage is unavailable"),
    );
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete from archive?",
    });

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Delete from Archive" }),
    );

    expect(
      screen.getByRole("alertdialog", { name: "Delete from archive?" }),
    ).toBeVisible();
    expect(within(dialog).getByText("src")).toBeVisible();
    expect(
      await screen.findByText("The operation could not be completed."),
    ).toBeVisible();
  });

  it("[UI-VOLUME-SPLIT-FLOW] explains and starts split output with an explicit destination", async () => {
    await openRecentArchive();
    bridge.openDialog.mockResolvedValueOnce("/tmp/parts");
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "split",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output folder" }),
    );
    await userEvent.clear(
      within(dialog).getByLabelText("Maximum part size (MB)"),
    );
    await userEvent.type(
      within(dialog).getByLabelText("Maximum part size (MB)"),
      "16",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_split", {
      request: {
        archivePath: recent.path,
        outputDirectory: "/tmp/parts",
        maxPartBytes: 16 * 1024 * 1024,
      },
    });
  });

  it("[UI-UX-SPLIT-SIZE-VALIDATION] explains an invalid part size beside the field", async () => {
    await openRecentArchive();
    bridge.openDialog.mockResolvedValueOnce("/tmp/parts");
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    const size = within(dialog).getByLabelText("Maximum part size (MB)");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output folder" }),
    );
    await userEvent.clear(size);
    await userEvent.type(size, "0");

    expect(size).toHaveAttribute("aria-invalid", "true");
    expect(size).toHaveAccessibleDescription(
      "Enter a part size of at least 0.001 MB.",
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Enter a part size of at least 0.001 MB.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Start" }),
    ).toBeDisabled();
  });

  it("[UI-VOLUME-CONCAT-FLOW] combines a rejected volume directly from home", async () => {
    await renderHome();
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_open")
          throw { code: "SPLIT_ARCHIVE", message: "split", retryable: false };
        return originalInvoke(command, args);
      },
    );
    bridge.openDialog.mockResolvedValueOnce("/tmp/demo.part2.pna");
    bridge.saveDialog.mockResolvedValueOnce("/tmp/demo-combined.pna");
    await userEvent.click(
      screen.getAllByRole("button", { name: "Open archive" })[0],
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Combine parts" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Combine parts" });
    expect(within(dialog).queryByRole("combobox")).not.toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_concat", {
      request: {
        parts: ["/tmp/demo.part2.pna"],
        outputPath: "/tmp/demo-combined.pna",
      },
    });
  });

  it("[UI-VOLUME-CONCAT-FLOW] requires one discoverable part and an output before starting", async () => {
    await openRecentArchive();
    bridge.openDialog.mockResolvedValueOnce("/tmp/demo.part2.pna");
    bridge.saveDialog.mockResolvedValueOnce("/tmp/demo-combined.pna");
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "concat",
    );
    expect(
      within(dialog).getByText(/Choose any one part.*discovered and validated/),
    ).toBeVisible();
    const start = within(dialog).getByRole("button", { name: "Start" });
    expect(start).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose any part" }),
    );
    expect(start).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    expect(start).toBeEnabled();
    await userEvent.click(start);
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_concat", {
      request: {
        parts: ["/tmp/demo.part2.pna"],
        outputPath: "/tmp/demo-combined.pna",
      },
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Archive tools" }),
      ).not.toBeInTheDocument();
    });
  });

  it("[UI-NORMALIZE-IMPACT-SUMMARY] explains the non-destructive impact of every normalization operation", async () => {
    await openRecentArchive();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    const operation = within(dialog).getByLabelText("Operation");

    await userEvent.selectOptions(operation, "sort");
    expect(
      within(dialog).getByText(
        "Writes a separate copy with entries reordered by name. File data, encryption, and supported metadata are preserved.",
      ),
    ).toBeVisible();

    await userEvent.selectOptions(operation, "strip");
    expect(
      within(dialog).getByText(
        "Writes a separate copy using only the preservation options selected below. File data and integrity digests are retained.",
      ),
    ).toBeVisible();

    await userEvent.selectOptions(operation, "migrate");
    expect(
      within(dialog).getByText(
        "Writes a separate copy with metadata represented by the current PNA library. File data and the source archive are unchanged.",
      ),
    ).toBeVisible();
  });

  it("[UI-PICKER-TOOLS-ERROR] reports an output picker failure inside archive tools", async () => {
    await openRecentArchive();
    bridge.saveDialog.mockRejectedValueOnce(
      new Error("save picker unavailable"),
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "sort",
    );

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );

    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "The operation could not be completed.",
    );
  });

  it("[UI-NORMALIZE-PAYLOADS] sends every selected normalization option to its typed job command", async () => {
    await openRecentArchive();
    bridge.saveDialog
      .mockResolvedValueOnce("/tmp/sorted.pna")
      .mockResolvedValueOnce("/tmp/stripped.pna")
      .mockResolvedValueOnce("/tmp/migrated.pna");

    const openTools = async () => {
      await userEvent.click(screen.getByRole("button", { name: "More" }));
      await userEvent.click(
        screen.getByRole("menuitem", { name: "Archive tools" }),
      );
      return screen.getByRole("dialog", { name: "Archive tools" });
    };

    let dialog = await openTools();
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "sort",
    );
    await userEvent.click(within(dialog).getByLabelText("Descending order"));
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_sort", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/sorted.pna",
        password: null,
        descending: true,
      },
    });

    dialog = await openTools();
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "strip",
    );
    await userEvent.click(within(dialog).getByLabelText("Keep timestamps"));
    await userEvent.click(
      within(dialog).getByLabelText("Keep ownership and permissions"),
    );
    await userEvent.click(
      within(dialog).getByLabelText("Keep extended attributes"),
    );
    await userEvent.click(within(dialog).getByLabelText("Keep private chunks"));
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_strip_metadata", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/stripped.pna",
        password: null,
        keepTimestamps: true,
        keepPermissions: true,
        keepXattrs: true,
        keepPrivateChunks: true,
      },
    });

    dialog = await openTools();
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "migrate",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_migrate", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/migrated.pna",
        password: null,
      },
    });
  });

  it("[UI-NORMALIZE-ENCRYPTED-PASSWORD] forwards and clears the password for every encrypted normalization job", async () => {
    const encryptedSummary: ArchiveSummary = {
      ...summary,
      solid: true,
      encryptionMethods: ["AES"],
    };
    installInvokeHandler({
      recentItems: [recent],
      openResults: {
        [recent.path]: {
          handle: encryptedSummary.handle,
          summary: encryptedSummary,
        },
      },
    });
    bridge.saveDialog
      .mockResolvedValueOnce("/tmp/sorted.pna")
      .mockResolvedValueOnce("/tmp/stripped.pna")
      .mockResolvedValueOnce("/tmp/migrated.pna");
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );

    for (const [operation, command, outputPath] of [
      ["sort", "job_start_sort", "/tmp/sorted.pna"],
      ["strip", "job_start_strip_metadata", "/tmp/stripped.pna"],
      ["migrate", "job_start_migrate", "/tmp/migrated.pna"],
    ] as const) {
      await userEvent.click(screen.getByRole("button", { name: "More" }));
      await userEvent.click(
        screen.getByRole("menuitem", { name: "Archive tools" }),
      );
      const dialog = screen.getByRole("dialog", { name: "Archive tools" });
      await userEvent.selectOptions(
        within(dialog).getByLabelText("Operation"),
        operation,
      );
      const password = within(dialog).getByLabelText("Password");
      expect(password).toHaveValue("");
      const start = within(dialog).getByRole("button", { name: "Start" });
      expect(start).toBeDisabled();
      await userEvent.type(password, "secret");
      await userEvent.click(
        within(dialog).getByRole("button", { name: "Choose output file" }),
      );
      await userEvent.click(start);
      expect(bridge.invoke).toHaveBeenCalledWith(
        command,
        expect.objectContaining({
          request: expect.objectContaining({
            archivePath: recent.path,
            outputPath,
            password: "secret",
          }),
        }),
      );
    }
  });

  it("[UI-NORMALIZE-ERROR-RECOVERY] keeps the selected output and operation when submission fails", async () => {
    await openRecentArchive();
    bridge.saveDialog.mockResolvedValueOnce("/tmp/demo-sorted.pna");
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Archive tools" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Archive tools" });
    await userEvent.selectOptions(
      within(dialog).getByLabelText("Operation"),
      "sort",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose output file" }),
    );
    bridge.invoke.mockRejectedValueOnce(new Error("output is read-only"));

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Start" }),
    );

    expect(screen.getByRole("dialog", { name: "Archive tools" })).toBeVisible();
    expect(within(dialog).getByText("/tmp/demo-sorted.pna")).toBeVisible();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "The operation could not be completed.",
    );
    expect(within(dialog).getByLabelText("Operation")).toHaveValue("sort");
  });

  it("[UI-SEARCH-EMPTY] submits a trimmed query and shows the no-results state", async () => {
    await openRecentArchive();
    const search = screen.getByRole("textbox", { name: "Search archive" });
    await userEvent.type(search, "  missing  {Enter}");
    expect(bridge.invoke).toHaveBeenCalledWith("archive_search", {
      handle: summary.handle,
      query: "missing",
      sort: { field: "name", direction: "asc" },
      cursor: undefined,
      limit: 200,
    });
    expect(await screen.findByText("No matching items")).toBeVisible();
    expect(screen.getByText("Search results for “missing”")).toBeVisible();
  });

  it("requests the same search order on every page and restarts paging on a sort change", async () => {
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation((command, args) => {
      if (command === "archive_search") {
        return Promise.resolve({
          items: args.cursor ? [] : [directory],
          nextCursor: args.cursor ? null : "1",
          totalCount: 2,
        });
      }
      return originalInvoke(command, args);
    });
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Search archive" }),
      "src{Enter}",
    );
    await userEvent.click(screen.getByRole("button", { name: /^Name/ }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Load more" }),
    );
    expect(
      bridge.invoke.mock.calls
        .filter(([command]) => command === "archive_search")
        .map(([, args]) => [args.cursor, args.sort]),
    ).toEqual([
      [undefined, { field: "name", direction: "asc" }],
      [undefined, { field: "name", direction: "desc" }],
      ["1", { field: "name", direction: "desc" }],
    ]);
  });

  it("[UI-UX-ARCHIVE-CONTEXT-RESET] opens another archive at its root with no inherited search", async () => {
    const otherSummary: ArchiveSummary = {
      ...summary,
      handle: "archive-2",
      path: "/tmp/other.pna",
      displayName: "other.pna",
    };
    installInvokeHandler({
      recentItems: [recent],
      openResults: {
        [recent.path]: { handle: summary.handle, summary },
        [otherSummary.path]: {
          handle: otherSummary.handle,
          summary: otherSummary,
        },
      },
    });
    bridge.openDialog.mockResolvedValueOnce(otherSummary.path);
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const search = await screen.findByRole("textbox", {
      name: "Search archive",
    });
    await userEvent.type(search, "missing{Enter}");
    expect(
      await screen.findByText("Search results for “missing”"),
    ).toBeVisible();

    await userEvent.click(
      screen.getByRole("button", { name: "Open another archive" }),
    );

    expect((await screen.findAllByText("other.pna")).length).toBeGreaterThan(0);
    expect(screen.getByRole("textbox", { name: "Search archive" })).toHaveValue(
      "",
    );
    expect(
      screen.queryByText("Search results for “missing”"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("navigation", { name: "Current folder" }),
    ).toHaveTextContent("other.pna");
    expect(
      screen.getByRole("navigation", { name: "Current folder" }),
    ).not.toHaveTextContent("missing");
  });

  it("[UI-UX-SEARCH-SUBMIT-AFFORDANCE] offers a visible search action in addition to Enter", async () => {
    await openRecentArchive();
    const search = screen.getByRole("textbox", { name: "Search archive" });
    await userEvent.type(search, "missing");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(bridge.invoke).toHaveBeenCalledWith("archive_search", {
      handle: summary.handle,
      query: "missing",
      sort: { field: "name", direction: "asc" },
      cursor: undefined,
      limit: 200,
    });
  });

  it("opens a directory search result under its actual parents, not the search origin", async () => {
    const lib = { ...directory, id: "folder-lib", path: "lib", name: "lib" };
    const nested = {
      ...directory,
      id: "folder-doc",
      parentId: lib.id,
      path: "lib/doc",
      name: "doc",
    };
    const hit = {
      ...directory,
      id: "folder-api",
      parentId: nested.id,
      path: "lib/doc/api",
      name: "api",
    };
    installInvokeHandler({
      recentItems: [recent],
      rootItems: [directory, lib],
      searchItems: [hit],
    });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation((command, args) => {
      if (
        command === "archive_entry_details" &&
        args.entryId === hit.id &&
        args.includeAncestors
      )
        return Promise.resolve({ entry: hit, ancestors: [lib, nested] });
      return originalInvoke(command, args);
    });
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    await userEvent.click(
      await within(screen.getByLabelText("Archive tree")).findByRole("button", {
        name: "src",
      }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Search archive" }),
      "api{Enter}",
    );
    await userEvent.dblClick(
      await screen.findByRole("row", { name: /lib\/doc\/api/ }),
    );
    const trail = within(
      screen.getByRole("navigation", { name: "Current folder" }),
    );
    expect(
      (await trail.findAllByRole("button")).map((button) => button.textContent),
    ).toEqual(["demo.pna", "lib", "doc", "api"]);
    await userEvent.click(trail.getByRole("button", { name: "doc" }));
    expect(bridge.invoke).toHaveBeenCalledWith(
      "archive_children",
      expect.objectContaining({ parentEntryId: nested.id, filter: null }),
    );
  });

  it("[UI-UX-SEARCH-LOCATION] distinguishes same-name search results by relative path", async () => {
    const duplicateA: ArchiveEntry = {
      ...directory,
      id: "entry-a",
      path: "input/Folder A/same-name.txt",
      name: "same-name.txt",
      kind: "file",
      hasChildren: false,
    };
    const duplicateB: ArchiveEntry = {
      ...duplicateA,
      id: "entry-b",
      path: "input/Folder B/same-name.txt",
    };
    installInvokeHandler({
      recentItems: [recent],
      searchItems: [duplicateA, duplicateB],
    });
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const search = await screen.findByRole("textbox", {
      name: "Search archive",
    });
    await userEvent.type(search, "same-name{Enter}");

    expect(
      await screen.findByText("input/Folder A/same-name.txt"),
    ).toBeVisible();
    expect(screen.getByText("input/Folder B/same-name.txt")).toBeVisible();
  });

  it("[UI-OPEN-PASSWORD] requires a nonempty password without persisting it", async () => {
    installInvokeHandler({
      recentItems: [recent],
      bootstrapDelayMs: 25,
      openError: {
        code: "PASSWORD_REQUIRED",
        message: "backend message",
        retryable: true,
      },
    });
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Open" });
    expect(submit).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Password"), "secret");
    expect(submit).toBeEnabled();
  });

  it("closes the password prompt when a verified password reveals an unsupported archive", async () => {
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (command, args) => {
      if (command !== "archive_open") return originalInvoke(command, args);
      const code = !args.password
        ? "PASSWORD_REQUIRED"
        : args.password === "secret"
          ? "AMBIGUOUS_ENTRY_PATHS"
          : "WRONG_PASSWORD";
      throw {
        code,
        message: code,
        retryable: code !== "AMBIGUOUS_ENTRY_PATHS",
      };
    });
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const password = await screen.findByLabelText("Password");
    await userEvent.type(password, "wrong{Enter}");
    expect(
      await screen.findByText(
        "The password is incorrect or the encrypted data could not be read.",
      ),
    ).toBeVisible();
    await userEvent.clear(password);
    await userEvent.type(password, "secret{Enter}");
    expect(
      await screen.findByText(
        /Opening archives with duplicate non-directory paths/,
      ),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("archive-browser")).not.toBeInTheDocument();
  });

  it("[UI-OPEN-WRONG-PASSWORD-RECOVERY] recovers and reuses only the verified password within its archive session", async () => {
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    const encryptedSummary = { ...summary, encryptionMethods: ["AES"] };
    bridge.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_open") {
          if (args?.path === "/tmp/other.pna") {
            return {
              handle: "archive-other",
              summary: {
                ...encryptedSummary,
                handle: "archive-other",
                path: "/tmp/other.pna",
                displayName: "other.pna",
              },
            };
          }
          if (!args?.password) {
            throw {
              code: "PASSWORD_REQUIRED",
              message: "password required",
              retryable: true,
            };
          }
          if (args?.password !== "secret") {
            throw {
              code: "WRONG_PASSWORD",
              message: "wrong password",
              retryable: true,
            };
          }
          return { handle: summary.handle, summary: encryptedSummary };
        }
        return originalInvoke(command, args);
      },
    );
    renderApp();
    const recentButton = await screen.findByRole("button", {
      name: /^demo\.pna \/tmp\/demo\.pna$/,
    });
    await userEvent.click(recentButton);
    const password = await screen.findByLabelText("Password");
    await userEvent.type(password, "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(
      await screen.findByText(
        "The password is incorrect or the encrypted data could not be read.",
      ),
    ).toBeVisible();
    expect(password).toHaveAttribute("aria-invalid", "true");
    expect(password).toHaveValue("wrong");
    expect(screen.getByRole("button", { name: "Open" })).toBeEnabled();

    await userEvent.clear(password);
    await userEvent.type(password, "secret");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(
      await screen.findByRole("button", { name: "Open another archive" }),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    let extract = screen.getByRole("dialog", { name: "Extract archive" });
    expect(within(extract).getByLabelText("Password")).toHaveValue("secret");
    bridge.openDialog.mockResolvedValueOnce("/tmp/restore");
    await userEvent.click(
      within(extract).getByRole("button", { name: "Choose destination" }),
    );
    await userEvent.click(
      within(extract).getByRole("button", { name: "Extract All Items" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_extract", {
      request: expect.objectContaining({
        archivePath: recent.path,
        password: "secret",
      }),
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Extract" })).toHaveFocus(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    extract = screen.getByRole("dialog", { name: "Extract archive" });
    const extractPassword = within(extract).getByLabelText("Password");
    expect(extractPassword).toHaveValue("secret");
    await userEvent.clear(extractPassword);
    await userEvent.type(extractPassword, "unverified");
    await userEvent.click(
      within(extract).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Extract" })).toHaveFocus(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    extract = screen.getByRole("dialog", { name: "Extract archive" });
    expect(within(extract).getByLabelText("Password")).toHaveValue("secret");
    await userEvent.click(
      within(extract).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Extract" })).toHaveFocus(),
    );
    bridge.openDialog.mockResolvedValueOnce("/tmp/other.pna");
    await userEvent.click(
      screen.getByRole("button", { name: "Open another archive" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("archive-home")).toHaveTextContent("other.pna"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    extract = screen.getByRole("dialog", { name: "Extract archive" });
    expect(within(extract).getByLabelText("Password")).toHaveValue("");
    await userEvent.click(
      within(extract).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Extract" })).toHaveFocus(),
    );
    await userEvent.click(screen.getByTestId("archive-home"));
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const reopen = await screen.findByRole("dialog", {
      name: "Password required",
    });
    expect(within(reopen).getByLabelText("Password")).toHaveValue("");
  });

  it("[UI-DIALOG-FOCUS-RETURN] restores the password trigger after Escape", async () => {
    installInvokeHandler({
      recentItems: [recent],
      openError: {
        code: "PASSWORD_REQUIRED",
        message: "password required",
        retryable: true,
      },
    });
    renderApp();
    const recentButton = await screen.findByRole("button", {
      name: /^demo\.pna \/tmp\/demo\.pna$/,
    });
    await userEvent.click(recentButton);
    await screen.findByRole("dialog", { name: "Password required" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(recentButton).toHaveFocus());
  });

  it("[UI-BROWSER-DIALOG-FOCUS-RETURN] restores an archive command after Escape", async () => {
    await openRecentArchive();
    const extract = screen.getByRole("button", { name: "Extract" });
    await userEvent.click(extract);
    await screen.findByRole("dialog", { name: "Extract archive" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(extract).toHaveFocus());
  });

  it("[UI-VIEW-ZOOM-SHORTCUTS] supports zoom in, out, and actual size", async () => {
    await renderHome();
    act(() => {
      window.dispatchEvent(
        new globalThis.KeyboardEvent("keydown", { metaKey: true, key: "+" }),
      );
      window.dispatchEvent(
        new globalThis.KeyboardEvent("keydown", { metaKey: true, key: "-" }),
      );
      window.dispatchEvent(
        new globalThis.KeyboardEvent("keydown", { metaKey: true, key: "0" }),
      );
    });
    await waitFor(() => {
      expect(bridge.setZoom).toHaveBeenNthCalledWith(1, 1.1);
      expect(bridge.setZoom).toHaveBeenNthCalledWith(2, 1);
      expect(bridge.setZoom).toHaveBeenNthCalledWith(3, 1);
    });
  });

  it("[UI-UX-OPEN-ERROR-RECOVERY] names the failed archive, offers recovery, and dismisses with Escape", async () => {
    installInvokeHandler({
      recentItems: [recent],
      bootstrapDelayMs: 25,
      openError: {
        code: "ARCHIVE_CORRUPT",
        message: "backend message",
        retryable: true,
      },
    });
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("/tmp/demo.pna");
    expect(
      within(alert).getByRole("button", { name: "Choose another archive" }),
    ).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("[UI-DROP-ARCHIVE] exposes drag feedback and opens the first PNA path", async () => {
    await renderHome();
    act(() =>
      bridge.dragHandler?.({
        payload: { type: "enter", paths: [], position: { x: 0, y: 0 } },
      } as DragDropEvent),
    );
    expect(screen.getByText("Drop a .pna archive to open it")).toBeVisible();
    act(() =>
      bridge.dragHandler?.({
        payload: {
          type: "drop",
          paths: ["/tmp/readme.txt", "/tmp/DEMO.PNA"],
          position: { x: 0, y: 0 },
        },
      } as DragDropEvent),
    );
    expect(
      await screen.findByRole("button", { name: "Open another archive" }),
    ).toBeVisible();
    expect(bridge.invoke).toHaveBeenCalledWith("archive_open", {
      path: "/tmp/DEMO.PNA",
      password: undefined,
    });
  });

  it("[UI-CREATE-EMPTY] opens the localized create state with creation disabled", async () => {
    await renderHome();
    await userEvent.click(
      screen.getByRole("button", { name: /Create new archive/ }),
    );
    expect(screen.getByText("Drop files here")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("[UI-CREATE-DROP-ISOLATION] keeps dropped archives in the create flow", async () => {
    await renderHome();
    await userEvent.click(
      screen.getByRole("button", { name: /Create new archive/ }),
    );
    const drop = {
      payload: {
        type: "drop",
        paths: ["/tmp/source.pna"],
        position: { x: 0, y: 0 },
      },
    } as DragDropEvent;

    act(() => bridge.dragHandlers.forEach((handler) => handler(drop)));

    expect(await screen.findByText("/tmp/source.pna")).toBeVisible();
    expect(bridge.invoke).not.toHaveBeenCalledWith("archive_open", {
      path: "/tmp/source.pna",
      password: undefined,
    });
  });

  it("[UI-P2-EXTRACT-JOB] starts extraction only after a destination is selected", async () => {
    await openRecentArchive();
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    const dialog = screen.getByRole("dialog");
    const start = within(dialog).getByRole("button", {
      name: "Extract All Items",
    });
    expect(start).toBeDisabled();
    expect(
      within(dialog).getByText(
        "A folder named demo will be created inside the selected destination.",
      ),
    ).toBeVisible();
    bridge.openDialog.mockResolvedValue("/tmp/restore");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose destination" }),
    );
    expect(start).toBeEnabled();
    await userEvent.click(start);
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_extract", {
      request: {
        archivePath: "/tmp/demo.pna",
        destination: "/tmp/restore",
        entries: [],
        password: null,
        conflict: "rename",
        restorePermissions: true,
        keepCompletedOnCancel: true,
      },
    });
  });

  it("[UI-PICKER-EXTRACT-ERROR] reports a destination picker failure inside extraction", async () => {
    await openRecentArchive();
    bridge.openDialog.mockRejectedValueOnce(
      new Error("destination picker unavailable"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Extract archive",
    });

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose destination" }),
    );

    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "The operation could not be completed.",
    );
  });

  it("[UI-UX-EXTRACT-SELECTED-DEFAULT] defaults to the selected item and names the extraction scope", async () => {
    await openRecentArchive();
    const selectedRow = await screen.findByRole("row", { name: /src Folder/ });
    await userEvent.click(selectedRow);
    await screen.findByRole("heading", { name: "Selected item" });

    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    const dialog = screen.getByRole("dialog", { name: "Extract archive" });
    expect(
      within(dialog).getByRole("checkbox", {
        name: "Extract only the selected items",
      }),
    ).toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: "Extract Selected Items" }),
    ).toBeDisabled();

    bridge.openDialog.mockResolvedValue("/tmp/restore");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Choose destination" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Extract Selected Items" }),
    );

    expect(bridge.invoke).toHaveBeenCalledWith("job_start_extract", {
      request: expect.objectContaining({ entries: ["src"] }),
    });
  });

  it("confirms and deletes multiple selected paths while keeping rename single-item", async () => {
    const user = userEvent.setup();
    await renderHome([recent]);
    const entries = [
      directory,
      { ...directory, id: "entry-docs", name: "docs", path: "docs" },
      { ...directory, id: "entry-assets", name: "assets", path: "assets" },
    ];
    installInvokeHandler({ recentItems: [recent], rootItems: entries });
    await user.click(
      screen.getByRole("button", { name: /^demo\.pna \/tmp\/demo\.pna$/ }),
    );
    const src = await screen.findByRole("row", { name: /src Folder/ });
    await user.click(src);
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("row", { name: /assets Folder/ }));
    await user.keyboard("{/Shift}");
    expect(screen.getByText(/^[0-9]+ selected$/)).toHaveTextContent(
      "3 selected",
    );
    await user.click(screen.getByRole("checkbox", { name: "Select docs" }));
    expect(screen.getByText(/^[0-9]+ selected$/)).toHaveTextContent(
      "2 selected",
    );
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitem", { name: "Rename" })).toHaveAttribute(
      "data-disabled",
    );
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete from archive?",
    });
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["src", "assets"]);
    bridge.saveDialog.mockResolvedValue("/tmp/demo-edited.pna");
    await user.click(
      within(dialog).getByRole("button", { name: "Delete from Archive" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_delete_entries", {
      request: {
        archivePath: recent.path,
        outputPath: "/tmp/demo-edited.pna",
        entries: ["src", "assets"],
        password: null,
      },
    });
  });

  it("extracts a keyboard-selected range and clears selection when entering a folder", async () => {
    const user = userEvent.setup();
    await renderHome([recent]);
    installInvokeHandler({
      recentItems: [recent],
      rootItems: [
        directory,
        { ...directory, id: "entry-docs", name: "docs", path: "docs" },
      ],
    });
    await user.click(
      screen.getByRole("button", { name: /^demo\.pna \/tmp\/demo\.pna$/ }),
    );
    const src = await screen.findByRole("row", { name: /src Folder/ });
    src.focus();
    await user.keyboard(" {Shift>}{ArrowDown}{/Shift}");
    expect(screen.getByText(/^[0-9]+ selected$/)).toHaveTextContent(
      "2 selected",
    );
    await user.click(screen.getByRole("button", { name: "Extract" }));
    const dialog = screen.getByRole("dialog", { name: "Extract archive" });
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["src", "docs"]);
    const scope = within(dialog).getByRole("checkbox", {
      name: "Extract only the selected items",
    });
    await user.click(scope);
    expect(within(dialog).queryByRole("listitem")).not.toBeInTheDocument();
    await user.click(scope);
    bridge.openDialog.mockResolvedValue("/tmp/restore");
    await user.click(
      within(dialog).getByRole("button", { name: "Choose destination" }),
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Extract Selected Items" }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith("job_start_extract", {
      request: expect.objectContaining({ entries: ["src", "docs"] }),
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Extract" })).toHaveFocus(),
    );
    const docs = screen.getByRole("row", { name: /docs Folder/ });
    docs.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByText(/^[0-9]+ selected$/)).toHaveTextContent(
        "0 selected",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Extract" }));
    expect(
      screen.getByRole("checkbox", { name: "Extract only the selected items" }),
    ).toBeDisabled();
  });

  it("[UI-P2-OPEN-SINGLE-FLIGHT] ignores duplicate open actions while indexing", async () => {
    await renderHome([recent]);
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === "archive_open") return new Promise(() => undefined);
      if (command === "job_list") return [];
      throw new Error(`Unexpected command: ${command}`);
    });
    const open = screen.getByRole("button", {
      name: /^demo\.pna \/tmp\/demo\.pna$/,
    });
    await userEvent.click(open);
    await userEvent.click(open);
    expect(
      bridge.invoke.mock.calls.filter(
        ([command]) => command === "archive_open",
      ),
    ).toHaveLength(1);
  });

  it("[UI-OPEN-CLI] opens a PNA path supplied by the registered command-line argument", async () => {
    installInvokeHandler();
    bridge.getMatches.mockResolvedValue({
      args: { source: { value: "/tmp/from-cli.pna" } },
    });
    renderApp();
    expect(
      await screen.findByRole("button", { name: "Open another archive" }),
    ).toBeVisible();
    expect(bridge.invoke).toHaveBeenCalledWith("archive_open", {
      path: "/tmp/from-cli.pna",
      password: undefined,
    });
    await waitFor(() => {
      expect(bridge.getMatches).toHaveBeenCalledTimes(1);
      expect(
        bridge.invoke.mock.calls.filter(
          ([command]) => command === "archive_open",
        ),
      ).toHaveLength(1);
    });
  });

  it("[UI-UPDATE-REOPEN-SAFE] opens an encrypted replacement before closing the old session", async () => {
    const encryptedSummary: ArchiveSummary = {
      ...summary,
      encryptionMethods: ["AES"],
    };
    let authenticated = false;
    bridge.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "app_bootstrap")
          return { productName: "Portable Network Archive", recent: [recent] };
        if (command === "job_list") return [];
        if (command === "archive_children")
          return { items: [directory], nextCursor: null, totalCount: 1 };
        if (command === "archive_open") {
          if (args?.password !== "secret") {
            throw {
              code: "PASSWORD_REQUIRED",
              message: "password required",
              retryable: true,
            };
          }
          const handle = authenticated ? "archive-refreshed" : "archive-old";
          authenticated = true;
          return {
            handle,
            summary: { ...encryptedSummary, handle },
          };
        }
        if (command === "archive_close") return undefined;
        throw new Error(`Unexpected command: ${command}`);
      },
    );
    renderApp();
    await userEvent.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    const password = await screen.findByLabelText("Password");
    await userEvent.type(password, "secret");
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("button", { name: "Open another archive" });
    await waitFor(() => expect(bridge.jobHandlers.length).toBeGreaterThan(0));

    act(() => {
      const event = {
        payload: {
          id: "job-append",
          kind: "append",
          status: "succeeded",
          phase: "done",
          currentItem: null,
          completedUnits: 1,
          totalUnits: 1,
          outputPath: recent.path,
          error: null,
          warnings: [],
        } satisfies JobSnapshot,
      };
      bridge.jobHandlers.forEach((handler) => handler(event));
    });

    await waitFor(() => {
      expect(bridge.invoke).toHaveBeenCalledWith("archive_open", {
        path: recent.path,
        password: "secret",
      });
      expect(bridge.invoke).toHaveBeenCalledWith("archive_close", {
        handle: "archive-old",
      });
    });
    const openCall = bridge.invoke.mock.calls.findLastIndex(
      ([command]) => command === "archive_open",
    );
    const closeCall = bridge.invoke.mock.calls.findLastIndex(
      ([command, args]) =>
        command === "archive_close" && args?.handle === "archive-old",
    );
    expect(openCall).toBeLessThan(closeCall);
    expect(
      screen.queryByRole("dialog", { name: "Password required" }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Extract" }));
    const extract = screen.getByRole("dialog", { name: "Extract archive" });
    expect(within(extract).getByLabelText("Password")).toHaveValue("secret");
  });

  it("preserves a newer creation draft when an earlier submission acknowledges after navigation", async () => {
    const user = userEvent.setup();
    installInvokeHandler({ recentItems: [recent] });
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    let resolveSubmission!: (value: unknown) => void;
    bridge.invoke.mockImplementation((command: string, args: unknown) =>
      command === "job_start_create"
        ? new Promise((resolve) => {
            resolveSubmission = resolve;
          })
        : originalInvoke(command, args),
    );
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await user.keyboard("{Control>}n{/Control}");
    bridge.openDialog.mockResolvedValueOnce(["/tmp/old.txt"]);
    await user.click(screen.getByRole("button", { name: "Add files" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    bridge.saveDialog.mockResolvedValueOnce("/tmp/old.pna");
    await user.click(screen.getByRole("button", { name: "Start creating" }));
    await user.click(screen.getByRole("button", { name: "Back to Home" }));
    await user.keyboard("{Control>}n{/Control}");
    expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Back", exact: true }));
    await user.click(screen.getByRole("button", { name: "Back", exact: true }));
    bridge.openDialog.mockResolvedValueOnce(["/tmp/new.txt"]);
    await user.click(screen.getByRole("button", { name: "Add files" }));
    await screen.findByText("/tmp/new.txt");
    await act(async () =>
      resolveSubmission({ id: "old-job", status: "queued" }),
    );
    expect(screen.getByText("/tmp/new.txt")).toBeVisible();
    expect(screen.getByText("/tmp/old.txt")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
    expect(
      bridge.invoke.mock.calls.filter(
        ([command]) => command === "job_start_create",
      ),
    ).toHaveLength(1);
  });

  it("retains the creation draft across navigation and resets it for a new app session", async () => {
    const user = userEvent.setup();
    installInvokeHandler({ recentItems: [recent] });
    const mounted = renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await user.keyboard("{Control>}n{/Control}");
    bridge.openDialog.mockResolvedValueOnce(["/tmp/draft.txt"]);
    await user.click(screen.getByRole("button", { name: "Add files" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByText("Advanced settings"));
    await user.selectOptions(screen.getByLabelText("Compression"), "xz");
    await user.selectOptions(screen.getByLabelText("Encryption"), "aes");
    await user.type(screen.getByLabelText("Password"), "session-secret");
    await user.type(
      screen.getByLabelText("Confirm password"),
      "session-secret",
    );
    await user.click(screen.getByRole("button", { name: "Next" }));
    const overwrite = screen.getByRole("checkbox");
    await user.click(overwrite);
    await user.click(screen.getByRole("button", { name: "Back to Home" }));
    expect(
      screen.queryByRole("region", { name: "Create archive wizard" }),
    ).not.toBeInTheDocument();
    await user.click(
      await screen.findByRole("button", {
        name: /^demo\.pna \/tmp\/demo\.pna$/,
      }),
    );
    await screen.findByTestId("archive-browser");
    await user.keyboard("{Control>}n{/Control}");
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByText("xz")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back", exact: true }));
    expect(screen.getByLabelText("Encryption")).toHaveValue("aes");
    expect(screen.getByLabelText("Compression")).toHaveValue("xz");
    expect(screen.getByLabelText("Password")).toHaveValue("session-secret");
    expect(screen.getByLabelText("Confirm password")).toHaveValue(
      "session-secret",
    );
    await user.click(screen.getByRole("button", { name: "Back", exact: true }));
    expect(screen.getByText("/tmp/draft.txt")).toBeVisible();
    mounted.unmount();
    renderApp();
    await screen.findByRole("heading", { name: "Recent archives" });
    await user.keyboard("{Control>}n{/Control}");
    expect(screen.getByText("No files or folders selected.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("stays in the current folder with fresh entry IDs after an in-place edit", async () => {
    await openRecentArchive();
    await userEvent.dblClick(
      await screen.findByRole("row", { name: /src Folder/ }),
    );
    await screen.findByText("This folder is empty");
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    const refreshed = { ...directory, id: "new-src" };
    const child = {
      ...directory,
      parentId: refreshed.id,
      id: "child",
      name: "lib",
      path: "src/lib",
    };
    bridge.invoke.mockImplementation((command, args) => {
      if (command === "archive_open")
        return Promise.resolve({
          handle: "refreshed",
          summary: { ...summary, handle: "refreshed" },
          folder: args.folderPath === "src" ? [refreshed] : [],
        });
      if (command === "archive_children" && args.handle === "refreshed")
        return Promise.resolve({
          items: args.parentEntryId === refreshed.id ? [child] : [refreshed],
          totalCount: 1,
        });
      return originalInvoke(command, args);
    });
    act(() =>
      bridge.jobHandlers.forEach((handler) =>
        handler({
          payload: {
            id: "finished-edit",
            kind: "rename",
            status: "succeeded",
            phase: "done",
            completedUnits: 1,
            outputPath: recent.path,
          },
        }),
      ),
    );
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith("archive_close", {
        handle: summary.handle,
      }),
    );
    expect(
      screen.getByRole("navigation", { name: "Current folder" }),
    ).toHaveTextContent("src");
    expect(
      await screen.findByRole("row", { name: /lib Folder/ }),
    ).toBeVisible();
  });

  it("preserves a creation draft when an edit to the retained archive finishes", async () => {
    await openRecentArchive();
    await userEvent.keyboard("{Control>}n{/Control}");
    bridge.openDialog.mockResolvedValueOnce(["/tmp/draft.txt"]);
    await userEvent.click(screen.getByRole("button", { name: "Add files" }));
    expect(await screen.findByText("/tmp/draft.txt")).toBeVisible();
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "archive_open")
          return Promise.resolve({
            handle: "refreshed",
            summary: { ...summary, handle: "refreshed" },
          });
        return originalInvoke(command, args);
      },
    );
    act(() =>
      bridge.jobHandlers.forEach((handler) =>
        handler({
          payload: {
            id: "finished-edit",
            kind: "append",
            status: "succeeded",
            phase: "done",
            completedUnits: 1,
            outputPath: recent.path,
          },
        }),
      ),
    );
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith("archive_close", {
        handle: summary.handle,
      }),
    );
    expect(screen.getByText("/tmp/draft.txt")).toBeVisible();
    expect(screen.queryByTestId("archive-browser")).not.toBeInTheDocument();
  });

  it("waits for a cold Finder request before offering a startup update", async () => {
    installInvokeHandler({
      openError: {
        code: "PASSWORD_REQUIRED",
        message: "password required",
        retryable: true,
      },
    });
    const finder = Promise.withResolvers<string[]>();
    const originalInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation((command, args) =>
      command === "take_opened_archives"
        ? finder.promise
        : originalInvoke(command, args),
    );
    bridge.checkForUpdate.mockResolvedValue({ version: "0.2.0" });
    renderApp();
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith("take_opened_archives"),
    );
    expect(
      screen.queryByRole("dialog", { name: "Software update" }),
    ).not.toBeInTheDocument();
    await act(async () => finder.resolve(["/tmp/locked.pna"]));
    const password = await screen.findByRole("dialog", {
      name: "Password required",
    });
    await userEvent.click(
      within(password).getByRole("button", { name: "Cancel" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Software update" }),
    ).toBeVisible();
  });

  it("[UI-UPDATER-LAUNCH-ARCHIVE] defers a startup offer until the launch archive password dialog closes", async () => {
    installInvokeHandler({
      openError: {
        code: "PASSWORD_REQUIRED",
        message: "password required",
        retryable: true,
      },
    });
    const source = Promise.withResolvers<{
      args: { source: { value: string } };
    }>();
    bridge.getMatches.mockReturnValue(source.promise);
    bridge.checkForUpdate.mockResolvedValue({ version: "0.2.0" });
    renderApp();
    await waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith("update_check"),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(async () =>
      source.resolve({ args: { source: { value: "/tmp/encrypted.pna" } } }),
    );
    const password = await screen.findByRole("dialog", {
      name: "Password required",
    });
    expect(
      screen.queryByRole("dialog", { name: "Software update", hidden: true }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(password).getByRole("button", { name: "Cancel" }),
    );
    const offer = await screen.findByRole("dialog", {
      name: "Software update",
    });
    expect(offer).toHaveTextContent("0.2.0");
    expect(bridge.invoke).not.toHaveBeenCalledWith(
      "update_install",
      expect.anything(),
    );
  });

  it.each([null, new Error("offline")])(
    "[UI-UPDATER-STARTUP-QUIET] checks quietly at startup when no update can be offered (%s)",
    async (result) => {
      installInvokeHandler();
      const pending = Promise.withResolvers<null>();
      bridge.checkForUpdate.mockReturnValue(pending.promise);
      renderApp(true);
      await waitFor(() =>
        expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      await act(async () => {
        if (result) pending.reject(result);
        else pending.resolve(null);
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Open archive" }),
      ).toBeEnabled();
    },
  );

  it("[UI-UPDATER-STARTUP-MENU] makes an ongoing startup check visible when requested from the menu", async () => {
    installInvokeHandler();
    const pending = Promise.withResolvers<null>();
    bridge.checkForUpdate.mockReturnValue(pending.promise);
    renderApp(true);
    await waitFor(() => expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => {
      void bridge.updateHandler?.();
    });
    const dialog = screen.getByRole("dialog", { name: "Software update" });
    expect(within(dialog).getByRole("status")).toBeVisible();
    await act(async () => pending.resolve(null));
    expect(dialog).toHaveTextContent("You are using the latest version.");
    expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      result: null,
      error: undefined,
      expected: "You are using the latest version.",
    },
    {
      result: null,
      error: "network unavailable",
      expected: "The update could not be completed.",
    },
  ])(
    "reports the native update check outcome: $expected",
    async ({ result, error, expected }) => {
      await renderHome();
      await waitFor(() =>
        expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1),
      );
      if (error) bridge.checkForUpdate.mockRejectedValue(error);
      else bridge.checkForUpdate.mockResolvedValue(result);
      await act(async () => {
        await bridge.updateHandler?.();
      });
      const dialog = await screen.findByRole("dialog", {
        name: "Software update",
      });
      expect(await within(dialog).findByText(expected)).toBeVisible();
      expect(bridge.checkForUpdate).toHaveBeenCalledTimes(2);
      expect(bridge.invoke).not.toHaveBeenCalledWith(
        "update_install",
        expect.anything(),
      );
    },
  );

  it.each(["startup", "menu"])(
    "[UI-UPDATER-STARTUP-OFFER] installs an available %s update only after confirmation",
    async (source) => {
      if (source === "menu") {
        await renderHome();
        await waitFor(() =>
          expect(bridge.checkForUpdate).toHaveBeenCalledTimes(1),
        );
        bridge.checkForUpdate.mockResolvedValue({ version: "0.2.0" });
        await act(async () => {
          await bridge.updateHandler?.();
        });
      } else {
        installInvokeHandler();
        bridge.checkForUpdate.mockResolvedValue({ version: "0.2.0" });
        renderApp(true);
      }
      const dialog = await screen.findByRole("dialog", {
        name: "Software update",
      });
      const install = await within(dialog).findByRole("button", {
        name: "Install update",
      });
      expect(dialog).toHaveTextContent("0.2.0");
      expect(
        bridge.invoke.mock.calls.filter(
          ([command]) => command === "update_install",
        ),
      ).toHaveLength(0);
      await userEvent.click(install);
      expect(
        await within(dialog).findByText(
          "The update is installed. Restart the application to use it.",
        ),
      ).toBeVisible();
      expect(bridge.invoke).toHaveBeenCalledWith("update_install", {
        version: "0.2.0",
      });
      expect(
        bridge.invoke.mock.calls.filter(
          ([command]) => command === "update_install",
        ),
      ).toHaveLength(1);
    },
  );

  it("[UI-MENU-CREATE] routes the native create menu and [UI-MENU-OPEN] routes the native open menu", async () => {
    await renderHome();
    act(() => bridge.menuHandler?.({ payload: "extract" }));
    expect(bridge.openDialog).toHaveBeenCalled();
    act(() => bridge.menuHandler?.({ payload: "create" }));
    expect(await screen.findByText("Drop files here")).toBeVisible();
  });

  it("[UI-SHORTCUT-CREATE] handles the platform create shortcut and [UI-SHORTCUT-OPEN] handles the open shortcut", async () => {
    await renderHome();
    await userEvent.keyboard("{Control>}n{/Control}");
    expect(await screen.findByText("Drop files here")).toBeVisible();
    await userEvent.keyboard("{Control>}o{/Control}");
    expect(bridge.openDialog).toHaveBeenCalled();
  });
});
