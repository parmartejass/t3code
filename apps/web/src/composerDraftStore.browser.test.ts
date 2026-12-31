import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "./composerDraftStore";

const IMAGE_KEY_PREFIX = `${COMPOSER_DRAFT_STORAGE_KEY}:image:`;
const DATA_URL = `data:image/png;base64,${"iVBORw0KGgo".repeat(2_000)}`;

function setup(name: string) {
  localStorage.clear();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return scopeThreadRef(EnvironmentId.make("environment-local"), ThreadId.make(name));
}

/** The store saves on a debounce; leaving the page saves at once. */
function save() {
  window.dispatchEvent(new Event("beforeunload"));
}

function image(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array(4)], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: "image/png",
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

async function pasteImage(threadRef: ReturnType<typeof setup>, id: string, dataUrl = DATA_URL) {
  const store = useComposerDraftStore.getState();
  store.addImage(threadRef, image(id));
  await store.syncPersistedAttachments(threadRef, [
    { id, name: `${id}.png`, mimeType: "image/png", sizeBytes: 4, dataUrl },
  ]);
}

function storedDrafts(): string {
  return localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
}

function draft(threadRef: ReturnType<typeof setup>) {
  return useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(threadRef)];
}

it("saves a typed prompt without rewriting the images already stored", async () => {
  const threadRef = setup("typing");
  useComposerDraftStore.getState().setPrompt(threadRef, "Fix the layout in the screenshot");
  await pasteImage(threadRef, "shot");
  expect(localStorage.getItem(`${IMAGE_KEY_PREFIX}shot`)).toBe(DATA_URL);
  expect(storedDrafts()).not.toContain("base64");

  using setItem = vi.spyOn(Storage.prototype, "setItem");
  useComposerDraftStore.getState().setPrompt(threadRef, "Fix the layout in the screenshot, then");
  save();
  const keys = setItem.mock.calls.map(([key]) => key);
  expect(keys).toEqual([COMPOSER_DRAFT_STORAGE_KEY]);
  expect(storedDrafts().length).toBeLessThan(1_000);
});

it("restores stored images when the page loads again", async () => {
  const threadRef = setup("reload");
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot");
  await pasteImage(threadRef, "shot");
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);

  await useComposerDraftStore.persist.rehydrate();

  expect(draft(threadRef)?.persistedAttachments.map((attachment) => attachment.dataUrl)).toEqual([
    DATA_URL,
  ]);
});

it("removes a stored image once no draft holds it", async () => {
  const threadRef = setup("remove");
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot");
  await pasteImage(threadRef, "shot");

  useComposerDraftStore.getState().removeImage(threadRef, "shot");
  save();

  expect(localStorage.getItem(`${IMAGE_KEY_PREFIX}shot`)).toBeNull();
});

it("stores its images again after another window saved over them", async () => {
  const threadRef = setup("windows");
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot");
  await pasteImage(threadRef, "shot");
  // Another window saves its own drafts, which do not hold this image.
  localStorage.setItem(
    COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify({ version: 9, state: { draftsByThreadKey: {} } }),
  );
  localStorage.removeItem(`${IMAGE_KEY_PREFIX}shot`);

  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot again");
  save();

  expect(localStorage.getItem(`${IMAGE_KEY_PREFIX}shot`)).toBe(DATA_URL);
  expect(storedDrafts()).toContain('"id":"shot"');
});

it("loads drafts saved with their images inline, then stores the images apart", async () => {
  const threadRef = setup("inline");
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot");
  await pasteImage(threadRef, "shot");
  const inline = storedDrafts().replace('"dataUrl":""', `"dataUrl":"${DATA_URL}"`);
  localStorage.clear();
  localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, inline);
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);

  await useComposerDraftStore.persist.rehydrate();
  expect(draft(threadRef)?.persistedAttachments.map((attachment) => attachment.dataUrl)).toEqual([
    DATA_URL,
  ]);
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot again");
  save();

  expect(storedDrafts()).not.toContain("base64");
  expect(localStorage.getItem(`${IMAGE_KEY_PREFIX}shot`)).toBe(DATA_URL);
});

it("keeps saving the prompt when an image does not fit in storage", async () => {
  const threadRef = setup("quota");
  useComposerDraftStore.getState().setPrompt(threadRef, "See the screenshot");
  const setItem = Storage.prototype.setItem;
  using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.startsWith(IMAGE_KEY_PREFIX)) throw new DOMException("full", "QuotaExceededError");
    setItem.call(this, key, value);
  });

  await pasteImage(threadRef, "shot");

  expect(storedDrafts()).toContain("See the screenshot");
  expect(storedDrafts()).not.toContain('"id":"shot"');
  expect(draft(threadRef)?.nonPersistedImageIds).toEqual(["shot"]);
});
