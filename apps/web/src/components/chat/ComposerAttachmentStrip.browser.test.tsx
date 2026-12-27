import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import {
  SafeRecordsMenuItem,
  SafeSpreadsheetInput,
  SafeSpreadsheetMenuItem,
} from "~/safe-xlsx/SafeSpreadsheetButton";
import { useSafeDatasetStore } from "~/safe-xlsx/store";
import { ChatComposerSafeDataMenuItems } from "~/fork/chat/ChatComposerForkControls";
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
} from "./ComposerAttachmentStrip";

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});

it("opens the safe spreadsheet picker only after the attach menu has closed", async () => {
  function Harness() {
    const inputRef = useRef<HTMLInputElement>(null);
    return (
      <>
        <SafeSpreadsheetInput ref={inputRef} onPickFiles={() => {}} />
        <ComposerAttachButton
          onOpenPicker={() => undefined}
          indicator
          menuItems={<SafeSpreadsheetMenuItem onPick={() => inputRef.current?.click()} />}
        />
      </>
    );
  }
  await using screen = await render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Add attachments or safe data" });
  expect(document.querySelector('[data-chat-composer-safe-indicator="true"]')).not.toBeNull();
  expect(trigger.element().querySelector("svg.lucide-plus")).not.toBeNull();
  let stateWhenPickerOpened: { readonly popup: boolean; readonly focusInMenu: boolean } | null =
    null;
  const pickerClick = vi
    .spyOn(document.querySelector<HTMLInputElement>('[data-safe-xlsx-input="true"]')!, "click")
    .mockImplementation(() => {
      stateWhenPickerOpened = {
        popup: document.querySelector('[data-slot="menu-popup"]') !== null,
        focusInMenu: document.activeElement?.closest('[role="menu"]') !== null,
      };
    });

  await trigger.click();
  const item = page.getByRole("menuitem", { name: /Safe spreadsheet \(.xlsx\)/ });
  await expect.element(item).toBeVisible();
  await item.click();

  await expect.poll(() => pickerClick.mock.calls.length).toBe(1);
  expect(stateWhenPickerOpened).toEqual({ popup: false, focusInMenu: false });
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
});

it("keeps Files, Folder and Secret above the masking records with their environment's count", async () => {
  const environmentId = EnvironmentId.make("attach-records");
  useSafeDatasetStore.getState().setRecordCount(environmentId, 5);
  await using screen = await render(
    <ComposerAttachButton
      onOpenPicker={() => undefined}
      onPickFolder={() => undefined}
      onAddSecret={() => undefined}
      menuItems={<SafeRecordsMenuItem environmentId={environmentId} />}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Add attachments or safe data" });
  expect(document.querySelector('[data-chat-composer-safe-indicator="true"]')).toBeNull();
  await trigger.click();
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: "Files…", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Folder…", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Secret…", exact: true })).toBeVisible();
  await expect
    .element(
      menu.getByRole("menuitem", { name: "Masking records (5)" }).getByText("5", { exact: true }),
    )
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
});

it("keeps the safe data menu where the environment takes no attachments", async () => {
  const environmentId = EnvironmentId.make("attach-safe-only");
  useSafeDatasetStore.getState().setRecordCount(environmentId, 2);
  await using screen = await render(
    <ComposerAttachButton
      indicator
      menuItems={
        <ChatComposerSafeDataMenuItems
          environmentId={environmentId}
          spreadsheet={{ busy: false, disabled: false, onPick: () => undefined }}
        />
      }
    />,
  );
  const trigger = screen.getByRole("button", { name: "Add safe data" });
  await expect.element(trigger).toBeVisible();
  await trigger.click();
  const menu = page.getByRole("menu");
  await expect
    .element(menu.getByRole("menuitem", { name: /Safe spreadsheet \(.xlsx\)/ }))
    .toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Masking records (2)" })).toBeVisible();
  await expect
    .element(menu.getByRole("menuitem", { name: "Files…", exact: true }))
    .not.toBeInTheDocument();
});

it("renders no entry at all where nothing can be added", async () => {
  await using screen = await render(<ComposerAttachButton onOpenPicker={undefined} />);
  expect(screen.container.querySelector("button")).toBeNull();
  expect(screen.container.querySelector('[data-chat-composer-safe-indicator="true"]')).toBeNull();
});
