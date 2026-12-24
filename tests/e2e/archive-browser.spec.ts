import { $, browser, expect } from "@wdio/globals";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import type { VerificationReport } from "../../src/features/jobs/api";
import type { ComparisonResult } from "../../src/features/jobs/api";

async function invokeTauri<T>(command: string, args?: Record<string, unknown>) {
  return browser.execute(
    async (name, payload) => {
      const internals = (
        window as typeof window & {
          __TAURI_INTERNALS__: {
            invoke: <R>(
              command: string,
              args?: Record<string, unknown>,
            ) => Promise<R>;
          };
        }
      ).__TAURI_INTERNALS__;
      return internals.invoke<T>(name, payload);
    },
    command,
    args,
  );
}

async function waitForJob(jobId: string) {
  await browser.waitUntil(
    async () => {
      const jobs =
        await invokeTauri<Array<{ id: string; status: string }>>("job_list");
      const status = jobs.find((job) => job.id === jobId)?.status;
      return (
        status === "succeeded" || status === "failed" || status === "cancelled"
      );
    },
    { timeout: 30_000, timeoutMsg: `job ${jobId} did not finish` },
  );
  const jobs = await invokeTauri<
    Array<{
      id: string;
      status: string;
      error?: string;
      verificationReport?: VerificationReport;
      comparisonReport?: ComparisonResult;
    }>
  >("job_list");
  return jobs.find((job) => job.id === jobId)!;
}

describe("Tauri archive browser", () => {
  it("unlocks an encrypted archive and previews decrypted content through the desktop runtime", async () => {
    // E2E-TAURI-CLI-OPEN, E2E-TAURI-ENCRYPTED-PASSWORD,
    // E2E-TAURI-REAL-SEARCH, E2E-TAURI-REAL-PREVIEW,
    // E2E-TAURI-ENCRYPTED-PREVIEW, E2E-TAURI-ENCRYPTED-WRONG-PASSWORD,
    // E2E-TAURI-SESSION-CLOSE
    const browserView = $('[data-testid="archive-browser"]');
    const passwordInput = $('input[type="password"]');
    await passwordInput.waitForExist({ timeout: 30_000 });
    await expect(browserView).not.toBeDisplayed();
    await passwordInput.click();
    await passwordInput.setValue("definitely-wrong");
    const submit = $('button[type="submit"]');
    await submit.waitForEnabled();
    await submit.click();

    const passwordError = $('[role="alert"]');
    await passwordError.waitForDisplayed({ timeout: 30_000 });
    await expect(passwordError).toHaveText(
      expect.stringMatching(/password is incorrect|パスワードが正しくない/iu),
    );
    await expect(browserView).not.toBeDisplayed();
    await expect($('[data-testid="archive-preview"]')).not.toBeDisplayed();

    await passwordInput.click();
    await passwordInput.setValue("secret");
    await submit.waitForEnabled();
    await submit.click();

    await browserView.waitForDisplayed({ timeout: 30_000 });
    await expect(browserView).toBeDisplayed();

    const tree = $('[data-testid="archive-tree"]');
    await expect(tree).toHaveText(expect.stringContaining("docs"));

    const search = $('[data-testid="archive-search"]');
    await search.setValue("readme.txt");
    await browser.execute(() => {
      document
        .querySelector<HTMLFormElement>('form[role="search"]')
        ?.requestSubmit();
    });

    const readme = $('[data-entry-path="docs/readme.txt"]');
    await readme.waitForDisplayed();
    await readme.click();

    const preview = $('[data-testid="archive-preview"]');
    await preview.waitForDisplayed();
    await expect(preview).toHaveText(
      expect.stringContaining(
        "PNA desktop E2E fixture: real Rust preview content.",
      ),
    );

    await $('[data-testid="archive-home"]').click();
    await expect($('[data-testid="home-view"]')).toBeDisplayed();
  });

  it("creates and selectively extracts exact content through the real job IPC", async () => {
    // E2E-P2-TAURI-CREATE-JOB, E2E-P2-TAURI-EXTRACT-JOB, E2E-P2-TAURI-EXTRACT-DESTINATION,
    // E2E-UX-JOB-RESULT-OPEN, E2E-UX-JOB-DISMISS
    const runtime = resolve(import.meta.dirname, "../../.e2e/runtime");
    rmSync(runtime, { recursive: true, force: true });
    mkdirSync(runtime, { recursive: true });
    const source = resolve(runtime, "gui-created.txt");
    const archive = resolve(runtime, "gui-created.pna");
    const destination = resolve(runtime, "selected-destination");
    writeFileSync(source, "created and restored through Tauri jobs\n");

    const create = await invokeTauri<{ id: string }>("job_start_create", {
      request: {
        sources: [source],
        outputPath: archive,
        overwrite: false,
        options: {
          solid: false,
          compression: "zstd",
          encryption: "aes",
          password: "secret",
          preservePermissions: true,
          reproducible: false,
        },
      },
    });
    expect((await waitForJob(create.id)).status).toBe("succeeded");
    expect(existsSync(archive)).toBe(true);

    await $('[data-testid="job-center-open"]').click();
    const createJob = $(
      `[role="dialog"][data-state="open"] [data-job-id="${create.id}"]`,
    );
    await createJob.waitForDisplayed();
    const openCreated = createJob.$('[data-job-action="open-output"]');
    await openCreated.waitForDisplayed();
    await openCreated.click();
    await browser.waitUntil(
      () =>
        $('input[name="archive-password"]')
          .isDisplayed()
          .catch(() => false),
      {
        timeout: 30_000,
        timeoutMsg: "created archive password prompt did not open",
      },
    );
    const createdPassword = $('input[name="archive-password"]');
    await createdPassword.setValue("secret");
    await $('[data-testid="archive-password-submit"]').click();
    await $('[data-testid="archive-browser"]').waitForDisplayed({
      timeout: 30_000,
    });
    const dismissCreate = $(`[data-testid="dismiss-job-${create.id}"]`);
    await dismissCreate.waitForDisplayed();
    await dismissCreate.click();
    await dismissCreate.waitForExist({ reverse: true });

    const extract = await invokeTauri<{ id: string }>("job_start_extract", {
      request: {
        archivePath: archive,
        destination,
        entries: ["gui-created.txt"],
        password: "secret",
        conflict: "ask",
        restorePermissions: true,
        keepCompletedOnCancel: true,
      },
    });
    expect((await waitForJob(extract.id)).status).toBe("succeeded");
    const restored = resolve(destination, "gui-created/gui-created.txt");
    expect(readFileSync(restored, "utf8")).toBe(
      "created and restored through Tauri jobs\n",
    );
    expect(existsSync(resolve(runtime, "gui-created", "gui-created.txt"))).toBe(
      false,
    );
  });

  it("appends content atomically and reopens it through real Rust IPC", async () => {
    // E2E-UPDATE-APPEND-REOPEN
    const runtime = resolve(import.meta.dirname, "../../.e2e/runtime-append");
    rmSync(runtime, { recursive: true, force: true });
    mkdirSync(runtime, { recursive: true });
    const original = resolve(runtime, "original.txt");
    const added = resolve(runtime, "added.txt");
    const archive = resolve(runtime, "updated.pna");
    writeFileSync(original, "original content\n");
    writeFileSync(added, "content added through the real append job\n");

    const create = await invokeTauri<{ id: string }>("job_start_create", {
      request: {
        sources: [original],
        outputPath: archive,
        overwrite: false,
        options: {
          solid: false,
          compression: "zstd",
          encryption: "aes",
          password: "secret",
          preservePermissions: true,
          reproducible: false,
        },
      },
    });
    expect((await waitForJob(create.id)).status).toBe("succeeded");

    const append = await invokeTauri<{ id: string }>("job_start_append", {
      request: {
        archivePath: archive,
        sources: [added],
        options: {
          solid: false,
          compression: "zstd",
          encryption: "aes",
          password: "secret",
          preservePermissions: true,
          reproducible: false,
        },
      },
    });
    expect((await waitForJob(append.id)).status).toBe("succeeded");

    const opened = await invokeTauri<{ handle: string }>("archive_open", {
      path: archive,
      password: "secret",
    });
    const search = (cursor: string | null) =>
      invokeTauri<{
        items: Array<{ id: string; path: string }>;
        nextCursor: string | null;
      }>("archive_search", {
        handle: opened.handle,
        query: ".txt",
        sort: { field: "name", direction: "desc" },
        cursor,
        limit: 1,
      });
    const first = await search(null);
    expect(first.items.map((entry) => entry.path)).toEqual(["original.txt"]);
    expect(first.nextCursor).toBe("1");
    const results = await search(first.nextCursor);
    expect(results.items.map((entry) => entry.path)).toEqual(["added.txt"]);
    expect(results.nextCursor).toBeNull();
    const preview = await invokeTauri<{ text: string }>("archive_preview", {
      handle: opened.handle,
      entryId: results.items[0].id,
      maxBytes: 64 * 1024,
    });
    expect(preview.text).toContain("content added through the real append job");
    await invokeTauri("archive_close", { handle: opened.handle });
  });

  it("verifies encrypted content with correct and wrong passwords through real job IPC", async () => {
    // E2E-VERIFY-COMPLETE-ENCRYPTED
    const runtime = resolve(import.meta.dirname, "../../.e2e/runtime-verify");
    rmSync(runtime, { recursive: true, force: true });
    mkdirSync(runtime, { recursive: true });
    const source = resolve(runtime, "verify.txt");
    const archive = resolve(runtime, "verify.pna");
    writeFileSync(source, "real encrypted verification content\n");

    const create = await invokeTauri<{ id: string }>("job_start_create", {
      request: {
        sources: [source],
        outputPath: archive,
        overwrite: false,
        options: {
          solid: false,
          compression: "store",
          encryption: "aes",
          password: "secret",
          preservePermissions: true,
          reproducible: false,
        },
      },
    });
    expect((await waitForJob(create.id)).status).toBe("succeeded");

    const correct = await invokeTauri<{ id: string }>("job_start_verify", {
      request: {
        archivePath: archive,
        password: "secret",
        mode: "complete",
      },
    });
    const correctResult = await waitForJob(correct.id);
    expect(correctResult.status).toBe("succeeded");
    expect(correctResult.verificationReport?.conclusion).toBe("passed");
    expect(correctResult.verificationReport?.filesChecked).toBe(1);
    // E2E-REPORT-EXPORT-JSON
    const exported = await invokeTauri<{ path: string }>(
      "report_export_verification",
      {
        request: {
          jobId: correct.id,
          format: "json",
          directory: runtime,
          locale: "en",
        },
      },
    );
    const reportPath = exported.path;
    expect(reportPath).toBe(resolve(runtime, "verify-verification.json"));
    const reportDocument = readFileSync(reportPath, "utf8");
    const parsed = JSON.parse(reportDocument) as {
      archive: { archiveName: string; sha256: string };
      verification: { conclusion: string; limitations: string[] };
    };
    expect(parsed.archive.archiveName).toBe("verify.pna");
    expect(parsed.archive.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(parsed.verification.conclusion).toBe("passed");
    expect(parsed.verification.limitations.length).toBeGreaterThan(0);
    expect(reportDocument).not.toContain(archive);
    expect(reportDocument).not.toContain("secret");

    const wrong = await invokeTauri<{ id: string }>("job_start_verify", {
      request: {
        archivePath: archive,
        password: "wrong",
        mode: "complete",
      },
    });
    const wrongResult = await waitForJob(wrong.id);
    expect(wrongResult.status).toBe("succeeded");
    expect(wrongResult.verificationReport?.conclusion).toBe("issues_found");
    expect(wrongResult.verificationReport?.checks).toContainEqual(
      expect.objectContaining({ code: "file_contents", status: "failed" }),
    );
  });

  it("compares real archives read-only and opens the paged result from the Job Center", async () => {
    // E2E-COMPARE-READ-ONLY-RESULT
    const runtime = resolve(import.meta.dirname, "../../.e2e/runtime-compare");
    rmSync(runtime, { recursive: true, force: true });
    const leftSourceDirectory = resolve(runtime, "left");
    const rightSourceDirectory = resolve(runtime, "right");
    mkdirSync(leftSourceDirectory, { recursive: true });
    mkdirSync(rightSourceDirectory, { recursive: true });
    const leftSource = resolve(leftSourceDirectory, "shared.txt");
    const rightSource = resolve(rightSourceDirectory, "shared.txt");
    const leftArchive = resolve(runtime, "left.pna");
    const rightArchive = resolve(runtime, "right.pna");
    writeFileSync(leftSource, "before comparison\n");
    writeFileSync(rightSource, "after comparison\n");

    for (const [source, outputPath] of [
      [leftSource, leftArchive],
      [rightSource, rightArchive],
    ]) {
      const create = await invokeTauri<{ id: string }>("job_start_create", {
        request: {
          sources: [source],
          outputPath,
          overwrite: false,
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
      expect((await waitForJob(create.id)).status).toBe("succeeded");
    }
    const leftBefore = readFileSync(leftArchive);
    const rightBefore = readFileSync(rightArchive);

    const comparison = await invokeTauri<{ id: string }>("job_start_compare", {
      request: {
        left: { kind: "archive", path: leftArchive, password: null },
        right: { kind: "archive", path: rightArchive, password: null },
      },
    });
    const completed = await waitForJob(comparison.id);
    expect(completed.status).toBe("succeeded");
    expect(completed.comparisonReport?.summary.contentChanged).toBe(1);
    const page = await invokeTauri<{
      items: Array<{ path: string; kind: string }>;
    }>("comparison_page", {
      request: {
        jobId: comparison.id,
        kinds: ["content_changed"],
        query: "shared",
        cursor: null,
        limit: 20,
      },
    });
    expect(page.items).toEqual([
      expect.objectContaining({
        path: "shared.txt",
        kind: "content_changed",
      }),
    ]);
    expect(readFileSync(leftArchive)).toEqual(leftBefore);
    expect(readFileSync(rightArchive)).toEqual(rightBefore);

    await $('[data-testid="job-center-open"]').click();
    const comparisonJob = $(
      `[role="dialog"][data-state="open"] [data-job-id="${comparison.id}"]`,
    );
    await comparisonJob.waitForDisplayed();
    const viewResult = comparisonJob.$('[data-job-action="view-comparison"]');
    await viewResult.waitForDisplayed({ timeout: 30_000 });
    await viewResult.click();
    await $('[data-testid="comparison-results-view"]').waitForDisplayed({
      timeout: 30_000,
    });
    await expect($('[data-comparison-path="shared.txt"]')).toBeDisplayed();
  });
});
