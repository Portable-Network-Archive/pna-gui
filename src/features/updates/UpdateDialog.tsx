"use client";

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Button, Dialog, Flex, Spinner } from "@radix-ui/themes";
import { useI18n } from "../i18n";

type UpdateStatus =
  | { kind: "checking" | "current" | "installed" }
  | { kind: "available"; version: string; automatic: boolean }
  | { kind: "installing"; version: string }
  | { kind: "error"; detail: string; version?: string };

export default function UpdateDialog({
  deferStartupOffer,
}: {
  deferStartupOffer: boolean;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<UpdateStatus>();
  const busyRef = useRef<"checking" | "installing" | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let manual = false;
    const check = async () => {
      if (disposed || busyRef.current) return;
      busyRef.current = "checking";
      try {
        const update = await invoke<{ version: string } | null>("update_check");
        if (disposed) return;
        if (update)
          setStatus({
            kind: "available",
            version: update.version,
            automatic: !manual,
          });
        else if (manual) setStatus({ kind: "current" });
      } catch (error) {
        if (!disposed && manual)
          setStatus({ kind: "error", detail: String(error) });
      } finally {
        manual = false;
        busyRef.current = undefined;
      }
    };
    void getCurrentWebviewWindow()
      .listen("tauri://update", () => {
        if (disposed || busyRef.current === "installing") return;
        manual = true;
        setStatus({ kind: "checking" });
        return check();
      })
      .then((cleanup) => {
        if (disposed) cleanup();
        else {
          unlisten = cleanup;
          void check();
        }
      })
      .catch((error) => {
        if (!disposed) setStatus({ kind: "error", detail: String(error) });
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const install = async (version: string) => {
    if (busyRef.current) return;
    busyRef.current = "installing";
    setStatus({ kind: "installing", version });
    try {
      await invoke("update_install", { version });
      setStatus({ kind: "installed" });
    } catch (error) {
      setStatus({ kind: "error", detail: String(error), version });
    } finally {
      busyRef.current = undefined;
    }
  };

  const busy = status?.kind === "checking" || status?.kind === "installing";
  const version = status && "version" in status ? status.version : undefined;
  const message =
    status?.kind === "checking"
      ? t("updateChecking")
      : status?.kind === "available"
        ? t("updateAvailable").replace("{version}", status.version)
        : status?.kind === "installing"
          ? t("updateInstalling")
          : status?.kind === "installed"
            ? t("updateInstalled")
            : status?.kind === "current"
              ? t("updateCurrent")
              : t("updateFailed");

  return (
    <Dialog.Root
      open={
        Boolean(status) &&
        !(status?.kind === "available" && status.automatic && deferStartupOffer)
      }
      onOpenChange={(open) => {
        if (!open && !busyRef.current) setStatus(undefined);
      }}
    >
      <Dialog.Content maxWidth="440px">
        <Dialog.Title>{t("updateTitle")}</Dialog.Title>
        <Dialog.Description>{message}</Dialog.Description>
        {busy && (
          <Flex gap="2" mt="3" role="status">
            <Spinner />
            {message}
          </Flex>
        )}
        {status?.kind === "error" && (
          <details>
            <summary>{t("verificationTechnicalDetail")}</summary>
            <p>{status.detail}</p>
          </details>
        )}
        <Flex mt="4" justify="end" gap="3">
          <Button
            variant="soft"
            color="gray"
            disabled={busy}
            onClick={() => setStatus(undefined)}
          >
            {t("close")}
          </Button>
          {version && !busy && (
            <Button onClick={() => void install(version)}>
              {status?.kind === "error" ? t("retry") : t("updateInstall")}
            </Button>
          )}
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}
