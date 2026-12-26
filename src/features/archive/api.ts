import { invoke } from "@tauri-apps/api/core";
import type {
  AppErrorDto,
  ArchiveEntryPage,
  BootstrapSnapshot,
  EntryDetails,
  EntryKind,
  OpenArchiveResult,
  PreviewDescriptor,
  SortSpec,
} from "./types";

export function normalizeAppError(error: unknown): AppErrorDto {
  if (typeof error === "object" && error !== null && "message" in error) {
    const candidate = error as Partial<AppErrorDto>;
    if (!candidate.code) {
      return {
        code: "INTERNAL_ERROR",
        message: "The operation could not be completed.",
        retryable: true,
        context: String(candidate.message),
      };
    }
    return {
      code: candidate.code,
      message: String(candidate.message),
      userAction: candidate.userAction,
      retryable: candidate.retryable ?? true,
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: "The operation could not be completed.",
    retryable: true,
    context: typeof error === "string" ? error : undefined,
  };
}

export const archiveApi = {
  takeOpenedArchives: () => invoke<string[]>("take_opened_archives"),
  bootstrap: () => invoke<BootstrapSnapshot>("app_bootstrap"),
  removeRecent: (path: string) =>
    invoke<BootstrapSnapshot["recent"]>("recent_remove", { path }),
  open: (path: string, password?: string, folderPath?: string) =>
    invoke<OpenArchiveResult>("archive_open", { path, password, folderPath }),
  close: (handle: string) => invoke<void>("archive_close", { handle }),
  children: (
    handle: string,
    parentEntryId: string | undefined,
    cursor: string | undefined,
    sort: SortSpec,
    kinds?: EntryKind[],
  ) =>
    invoke<ArchiveEntryPage>("archive_children", {
      handle,
      parentEntryId,
      cursor,
      limit: 200,
      sort,
      filter: kinds ? { kinds } : null,
    }),
  search: (
    handle: string,
    query: string,
    cursor: string | undefined,
    sort: SortSpec,
  ) =>
    invoke<ArchiveEntryPage>("archive_search", {
      handle,
      query,
      cursor,
      sort,
      limit: 200,
    }),
  details: (handle: string, entryId: string, includeAncestors?: boolean) =>
    invoke<EntryDetails>("archive_entry_details", {
      handle,
      entryId,
      includeAncestors,
    }),
  preview: (handle: string, entryId: string) =>
    invoke<PreviewDescriptor>("archive_preview", {
      handle,
      entryId,
      maxBytes: 262_144,
    }),
};
