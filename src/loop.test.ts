import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getAll, openDb, putMany } from "./idb.ts";
import { boot, createLoop, type Deps, type Loop } from "./loop.ts";
import type { Note } from "./model.ts";
import { emptyLocation, type ViewLocation } from "./view-location.ts";

const record = (path: string, body: string): Note => ({
  path,
  body,
  baseSha: "sha-0",
  pending: false,
  deleted: false,
  dirty: false,
  encoding: "utf8",
});

let db: IDBDatabase | undefined;
let root: HTMLElement;

const reset = async () => {
  db?.close();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase("notes");
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  db = await openDb();
};

const theDb = (): IDBDatabase => {
  if (!db) throw new Error("db was not opened");
  return db;
};

// Phase 1 behaviour is sync-free: no client, so nap() never leaves the device.
const localOnly = (): Deps => ({
  db: theDb(),
  github: null,
  shrink: async () => new ArrayBuffer(0),
  now: () => 1_700_000_000_000,
  schedule: (_ms, fire) => void queueMicrotask(fire),
});

const paint = async () => {
  await new Promise<void>((r) => queueMicrotask(() => r()));
};

const settle = async (loop: Loop) => {
  await loop.flush();
  await paint();
};

describe("appearance", () => {
  it("switches without replacing the editor or losing edits and undo history", async () => {
    const changes: string[] = [];
    const loop = createLoop({ ...localOnly(), theme: "light", onThemeChanged: t => changes.push(t) }, root);
    loop.propose({ kind: "hydrated", notes: [record("test.md", "Original")] });
    loop.propose({ kind: "opened", path: "test.md" });
    await settle(loop);
    const editor = root.querySelector<HTMLElement>(".cm-editor");
    if (!editor) throw new Error("no editor");
    const cm = EditorView.findFromDOM(editor);
    if (!cm) throw new Error("no editor view");
    cm.dispatch({ changes: { from: 8, insert: " and an edit" }, selection: { anchor: 8 } });
    await settle(loop);
    root.querySelector<HTMLButtonElement>(".theme-button")!.click();
    await settle(loop);
    expect(loop.model.theme).toBe("dark");
    expect(changes).toEqual(["dark"]);
    expect(root.querySelector(".cm-editor")).toBe(editor);
    expect(cm.state.selection.main.head).toBe(8);
    expect(loop.model.notes.get("test.md")?.body).toBe("Original and an edit");
    root.querySelector<HTMLButtonElement>("#undo-edit")!.click();
    await settle(loop);
    expect(loop.model.notes.get("test.md")?.body).toBe("Original");
    for (const mode of ["dump", "tasks", "archive", "trash", "settings"] as const) {
      loop.propose({ kind: "modeChanged", mode });
      await settle(loop);
      expect(root.querySelector(".theme-button")?.getAttribute("aria-label")).toBe("Switch to light theme");
    }
    loop.dispose();
  });
});

describe("audio storage test entry", () => {
  it("opens only on an explicit request and reports failure through the model", async () => {
    let opened = 0;
    const loop = createLoop({ ...localOnly(), audioStorageTest: {
      supported: true,
      open: async () => { opened++; return { ok: false, error: "Storage screen unavailable" }; },
    } }, root);
    loop.propose({ kind: "hydrated", notes: [] });
    loop.propose({ kind: "modeChanged", mode: "settings" });
    await loop.flush();
    expect(root.textContent).toContain("Audio storage test");
    expect(opened).toBe(0);
    loop.propose({ kind: "audioStorageTestRequested" });
    await loop.flush();
    expect(opened).toBe(1);
    expect(loop.model.error).toBe("Storage screen unavailable");
    loop.propose({ kind: "modeChanged", mode: "notes" });
    loop.propose({ kind: "modeChanged", mode: "settings" });
    await loop.flush();
    expect(opened).toBe(1);
  });

  it("keeps the entry hidden in unsupported browser builds", async () => {
    const loop = createLoop({ ...localOnly(), audioStorageTest: {
      supported: false, open: async () => ({ ok: true, value: undefined }),
    } }, root);
    loop.propose({ kind: "hydrated", notes: [] });
    loop.propose({ kind: "modeChanged", mode: "settings" });
    await loop.flush();
    expect(root.textContent).not.toContain("Audio storage test");
  });
});

beforeEach(async () => {
  await reset();
  document.body.innerHTML = '<div id="app"></div>';
  root = document.getElementById("app") as HTMLElement;
});

describe("the loop", () => {
  it("boots empty and renders", async () => {
    const loop = await boot(localOnly(), root);
    await paint();
    expect(loop.model.hydrated).toBe(true);
    expect(root.textContent).toContain("No note open.");
  });

  it("persists a created note without being told to", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "inbox/a.md" });
    await settle(loop);

    // Nothing called save(). nap() noticed the dirty note and acted.
    const stored = await getAll(theDb());
    expect(stored.map((r) => [r.path, r.body])).toEqual([["inbox/a.md", ""]]);
    expect(loop.model.notes.get("inbox/a.md")?.dirty).toBe(false);
  });

  it("persists an edit", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "edited", path: "a.md", body: "hello" });
    await settle(loop);

    expect((await getAll(theDb())).map((r) => [r.path, r.body])).toEqual([
      ["a.md", "hello"],
    ]);
  });

  it("persists a ticked box exactly like a typed edit", async () => {
    // This is the entire contract the tasks view relies on: the button sends
    // an edited proposal with one character flipped, and everything below
    // treats it as typing.
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "edited", path: "a.md", body: "- [ ] milk\n" });
    await settle(loop);
    loop.propose({ kind: "edited", path: "a.md", body: "- [x] milk\n" });
    await settle(loop);

    expect((await getAll(theDb())).map((r) => [r.path, r.body])).toEqual([
      ["a.md", "- [x] milk\n"],
    ]);
    expect(loop.model.notes.get("a.md")?.dirty).toBe(false);
  });

  it("survives a reload — the gate for this phase", async () => {
    const first = await boot(localOnly(), root);
    first.propose({ kind: "created", path: "inbox/thought.md" });
    first.propose({ kind: "edited", path: "inbox/thought.md", body: "kept" });
    await settle(first);

    // Drop everything but the database, exactly as a page refresh would.
    document.body.innerHTML = '<div id="app"></div>';
    const second = await boot(
      localOnly(),
      document.getElementById("app") as HTMLElement,
    );
    await paint();

    expect(second.model.notes.get("inbox/thought.md")?.body).toBe("kept");
    expect(second.model.notes.get("inbox/thought.md")?.dirty).toBe(false);
  });

  it("does not start a second write while one is in flight", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "a.md" });
    expect(loop.model.persisting).toBe(true);

    // An edit arriving mid-write must not launch a competing persist.
    loop.propose({ kind: "edited", path: "a.md", body: "typed while saving" });
    expect(loop.model.persisting).toBe(true);

    await settle(loop);
    // ...and the loop comes back for it, so the edit is not stranded.
    expect((await getAll(theDb())).map((r) => [r.path, r.body])).toEqual([
      ["a.md", "typed while saving"],
    ]);
    expect(loop.model.notes.get("a.md")?.dirty).toBe(false);
  });

  it("removes a purged note from the model", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "purged", path: "a.md" });
    await settle(loop);
    expect(loop.model.notes.size).toBe(0);
  });

  it("renders the note list and marks the open one", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [
        record("a.md", "A"),
        record("b.md", "B"),
      ],
    });
    loop.propose({ kind: "opened", path: "a.md" });
    await paint();

    const rows = root.querySelectorAll(".row");
    expect(rows.length).toBe(2);
    expect(rows[0]?.classList.contains("open")).toBe(true);
    expect(root.textContent).toContain("b.md");
  });

// The editor is CodeMirror, so its text lives in an EditorState rather than on
// an element. Everything below asks it the same two questions a textarea was
// asked before: what does it hold, and where is the caret.
const editorView = (): EditorView | null => {
  const host = root.querySelector<HTMLElement>("#editor-host");
  return host === null ? null : EditorView.findFromDOM(host);
};
const editorText = (): string => editorView()?.state.doc.toString() ?? "";
const caretAt = (): number => editorView()?.state.selection.main.head ?? -1;
const putCaret = (at: number): void => {
  editorView()?.dispatch({ selection: EditorSelection.cursor(at) });
};

  it("does not write over the editor while the model catches up", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [record("a.md", "hello")],
    });
    loop.propose({ kind: "opened", path: "a.md" });
    await paint();

    expect(editorText()).toBe("hello");

    // Typing, as the editor sees it: it already holds the new text and the model
    // is catching up. The paint that follows must leave both alone.
    editorView()!.dispatch({ changes: { from: 5, insert: " world" } });
    putCaret(11);
    loop.propose({ kind: "edited", path: "a.md", body: "hello world" });
    await paint();

    expect(editorText()).toBe("hello world");
    expect(caretAt()).toBe(11);
  });

  it("undoes and redoes through the buttons, and the model follows", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [record("a.md", "hello")],
    });
    await paint();
    loop.propose({ kind: "opened", path: "a.md" });
    await paint();

    const undo = root.querySelector<HTMLButtonElement>("#undo-edit");
    const redo = root.querySelector<HTMLButtonElement>("#redo-edit");
    if (undo === null || redo === null) throw new Error("no undo buttons");
    // A fresh note: nothing to undo, and both buttons say so.
    expect(undo.disabled).toBe(true);
    expect(redo.disabled).toBe(true);

    editorView()?.dispatch({ changes: { from: 5, insert: " world" } });
    await settle(loop);
    expect(loop.model.notes.get("a.md")?.body).toBe("hello world");
    expect(undo.disabled).toBe(false);

    undo.click();
    await settle(loop);
    expect(editorText()).toBe("hello");
    expect(loop.model.notes.get("a.md")?.body).toBe("hello");
    expect(redo.disabled).toBe(false);

    redo.click();
    await settle(loop);
    expect(editorText()).toBe("hello world");
    expect(loop.model.notes.get("a.md")?.body).toBe("hello world");
  });

  it("loads the note body when the open note changes", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [
        record("a.md", "A body"),
        record("b.md", "B body"),
      ],
    });
    await paint();
    loop.propose({ kind: "opened", path: "b.md" });
    await paint();

    expect(editorText()).toBe("B body");
  });

  it("surfaces a storage failure instead of dying silently", async () => {
    const loop = await boot(localOnly(), root);
    theDb().close(); // every later write now fails

    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    await paint();

    expect(loop.model.error).toContain("Could not save");
    expect(root.textContent).toContain("Could not save");
    expect(loop.model.persisting).toBe(false);
    // The note is still dirty: a failed write must not look like a saved one.
    expect(loop.model.notes.get("a.md")?.dirty).toBe(true);
  });

  it("stops retrying a failing write instead of spinning", async () => {
    const loop = await boot(localOnly(), root);
    theDb().close();

    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);

    // Without the latch, nap() would see a dirty note, write, fail, and go
    // straight round again — a hot loop for as long as the store is broken.
    expect(loop.model.persistBlocked).toBe(true);
    expect(loop.model.persisting).toBe(false);
  });

  it("tries again after the next user action", async () => {
    const loop = await boot(localOnly(), root);
    theDb().close();
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    expect(loop.model.persistBlocked).toBe(true);

    // Typing is the only honest signal that things may have changed.
    loop.propose({ kind: "edited", path: "a.md", body: "again" });
    expect(loop.model.persistBlocked).toBe(false);
    await settle(loop);
    expect(loop.model.persistBlocked).toBe(true); // failed again, latched again
  });

  it("clears a stale error once a write succeeds", async () => {
    const loop = await boot(localOnly(), root);
    loop.model.error = "something old";
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    expect(loop.model.error).toBeNull();
  });
});

afterEach(() => {
  // An open connection blocks deleteDatabase — including from another test file
  // sharing this process — so never leave one behind.
  db?.close();
  db = undefined;
});

describe("deleting for good reaches the device, not just the model", () => {
  it("keeps a deleted note deleted across a reload", async () => {
    const first = await boot(localOnly(), root);
    first.propose({ kind: "created", path: "a.md" });
    first.propose({ kind: "edited", path: "a.md", body: "delete me" });
    await settle(first);
    expect((await getAll(theDb())).map((r) => r.path)).toEqual(["a.md"]);

    first.propose({ kind: "purged", path: "a.md" });
    await settle(first);

    // Removing it from the map is not enough: nap() only writes notes it can
    // still see, so without an explicit forget the record survives and the note
    // returns from the dead on the next boot.
    expect(await getAll(theDb())).toEqual([]);

    document.body.innerHTML = '<div id="app"></div>';
    const second = await boot(
      localOnly(),
      document.getElementById("app") as HTMLElement,
    );
    await settle(second);
    expect([...second.model.notes.keys()]).toEqual([]);
  });

  it("forgets a synced note once its remote delete lands", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [{ ...record("a.md", "text"), baseSha: "sha-1" }],
    });
    await settle(loop);

    loop.propose({ kind: "purged", path: "a.md" });
    await settle(loop);
    // Still a tombstone: the remote has not been told yet.
    expect((await getAll(theDb())).map((r) => [r.path, r.deleted])).toEqual([
      ["a.md", true],
    ]);

    loop.propose({ kind: "removed", path: "a.md" });
    await settle(loop);
    expect(await getAll(theDb())).toEqual([]);
  });

  it("stops forgetting a path that comes back", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "purged", path: "a.md" });
    // Recreated before the forget has been written.
    loop.propose({ kind: "created", path: "a.md" });
    loop.propose({ kind: "edited", path: "a.md", body: "back" });
    await settle(loop);

    // A queued deletion must not erase the note that replaced it.
    expect((await getAll(theDb())).map((r) => [r.path, r.body])).toEqual([
      ["a.md", "back"],
    ]);
    expect(loop.model.forgotten.size).toBe(0);
  });

  it("forgets a note deleted on another device", async () => {
    const loop = await boot(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [{ ...record("a.md", "text"), baseSha: "sha-1" }],
    });
    await settle(loop);

    loop.propose({ kind: "pulled", notes: [], gone: ["a.md"], remaining: 0 });
    await settle(loop);
    expect(await getAll(theDb())).toEqual([]);
  });
});

describe("the path box after a refused rename", () => {
  it("goes back to naming the note that is actually open", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({
      kind: "hydrated",
      notes: [record("a.md", "A"), record("b.md", "B")],
    });
    loop.propose({ kind: "opened", path: "a.md" });
    await paint();

    const field = root.querySelector("input.pathfield") as HTMLInputElement;
    expect(field.value).toBe("a.md");

    // What a refused rename leaves behind: the typed name in the box, and the
    // original note still open. The box used to go on showing b.md.
    field.value = "b.md";
    loop.propose({ kind: "renamed", from: "a.md", to: "b.md" });
    await paint();

    expect(loop.model.openPath).toBe("a.md");
    expect(field.value).toBe("a.md");
  });

  it("leaves the box alone while it is being typed in", async () => {
    const loop = createLoop(localOnly(), root);
    loop.propose({ kind: "hydrated", notes: [record("a.md", "A")] });
    loop.propose({ kind: "opened", path: "a.md" });
    await paint();

    const field = root.querySelector("input.pathfield") as HTMLInputElement;
    field.focus();
    field.value = "half-typed-na";
    loop.propose({ kind: "edited", path: "a.md", body: "A!" });
    await paint();

    // Rewriting under the cursor mid-word would be worse than the bug.
    expect(field.value).toBe("half-typed-na");
  });
});

describe("restoring a tab", () => {
  it("restores each saved view without publishing an intermediate first-note location", async () => {
    await putMany(theDb(), [record("aaa.md", "First"), record("z-last.md", "Last")]);
    for (const mode of ["notes", "dump", "tasks", "archive", "trash", "settings"] as const) {
      const initialView: ViewLocation = { mode, openPath: "z-last.md", preview: true };
      const saved: ViewLocation[] = [];
      const loop = await boot({ ...localOnly(), initialView, onViewChanged: view => saved.push(view) }, root);
      await settle(loop);
      expect(loop.model.mode).toBe(mode);
      expect(loop.model.openPath).toBe("z-last.md");
      expect(loop.model.preview).toBe(true);
      expect(saved).toEqual([initialView]);
      loop.propose({ kind: "resumed" });
      await settle(loop);
      expect(saved).toEqual([initialView]);
      loop.dispose();
    }
  });

  it("keeps preview for a reloaded note URL, but not for a different deep link", async () => {
    await putMany(theDb(), [record("one.md", "One"), record("two.md", "Two")]);
    const initialView: ViewLocation = { mode: "notes", openPath: "one.md", preview: true };
    for (const path of ["one.md", "two.md"]) {
      const loop = await boot({ ...localOnly(), initialView }, root, path);
      await settle(loop);
      expect(loop.model.openPath).toBe(path);
      expect(loop.model.preview).toBe(path === "one.md");
      loop.dispose();
    }
  });

  it("a fresh root does not choose the first cached note", async () => {
    await putMany(theDb(), [record("aaa.md", "First")]);
    const loop = await boot(localOnly(), root);
    await settle(loop);
    expect(loop.model.openPath).toBeNull();
    loop.propose({ kind: "pulled", notes: [record("b.md", "Other")], gone: [], remaining: 0 });
    await settle(loop);
    expect(loop.model.openPath).toBeNull();
    loop.dispose();
  });

  it("an explicit note link overrides the remembered tab and waits for its actual note", async () => {
    await putMany(theDb(), [record("aaa.md", "First")]);
    const navigations: string[] = [];
    const loop = await boot({ ...localOnly(), initialView: { ...emptyLocation, mode: "dump" },
      navigate: url => navigations.push(url) }, root, "not-yet-cached.md");
    await settle(loop);
    expect(loop.model.openPath).toBeNull();
    expect(navigations).toEqual(["/not-yet-cached.md"]);
    loop.propose({ kind: "pulled", notes: [record("not-yet-cached.md", "Arrived")], gone: [], remaining: 0 });
    await settle(loop);
    expect(loop.model.openPath).toBe("not-yet-cached.md");
    expect(loop.model.mode).toBe("notes");
    expect(navigations).toEqual(["/not-yet-cached.md"]);
    loop.dispose();
  });

  it("records root-to-root mode changes even though their URLs are identical", async () => {
    const saved: ViewLocation[] = [];
    const loop = await boot({ ...localOnly(), onViewChanged: view => saved.push(view) }, root);
    await settle(loop);
    for (const mode of ["dump", "tasks", "archive"] as const) {
      loop.propose({ kind: "modeChanged", mode });
      await settle(loop);
      expect(saved.at(-1)?.mode).toBe(mode);
    }
    expect(saved.map(view => view.mode)).toEqual(["notes", "dump", "tasks", "archive"]);
    loop.dispose();
  });
});

describe("the address bar", () => {
  const track = (): { calls: Array<[string, string]>; deps: Deps } => {
    const calls: Array<[string, string]> = [];
    return {
      calls,
      deps: { ...localOnly(), navigate: (url, title) => void calls.push([url, title]) },
    };
  };

  it("names the open note, and says so once", async () => {
    const { calls, deps } = track();
    const loop = await boot(deps, root);
    loop.propose({ kind: "created", path: "health/markers.md" });
    await settle(loop);

    expect(calls.at(-1)).toEqual(["/health/markers.md", "markers — notes"]);
    // Repainting is not navigating. Every paint reporting the same place would
    // be a history entry per keystroke.
    const before = calls.length;
    loop.propose({ kind: "edited", path: "health/markers.md", body: "typed" });
    await settle(loop);
    expect(calls.length).toBe(before);
  });

  it("goes back to the root when the note is left behind", async () => {
    const { calls, deps } = track();
    const loop = await boot(deps, root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "modeChanged", mode: "dump" });
    await settle(loop);

    expect(calls.at(-1)).toEqual(["/", "notes"]);
  });

  it("follows a rename, so a bookmark is never left pointing at nothing", async () => {
    const { calls, deps } = track();
    const loop = await boot(deps, root);
    loop.propose({ kind: "created", path: "a.md" });
    await settle(loop);
    loop.propose({ kind: "renamed", from: "a.md", to: "b.md" });
    await settle(loop);

    expect(calls.at(-1)).toEqual(["/b.md", "b — notes"]);
  });

  it("opens the note a cold load asked for, not the one hydrating picked", async () => {
    const first = await boot(localOnly(), root);
    first.propose({ kind: "created", path: "aaa.md" });
    first.propose({ kind: "created", path: "zzz.md" });
    await settle(first);

    document.body.innerHTML = '<div id="app"></div>';
    const second = await boot(
      localOnly(),
      document.getElementById("app") as HTMLElement,
      "zzz.md",
    );
    await paint();
    expect(second.model.openPath).toBe("zzz.md");
  });

  it("ignores a link to a note this device has not synced yet", async () => {
    // Rather than an error toast, which reads as the app being broken when the
    // truth is only that the pull has not finished.
    const loop = await boot(localOnly(), root, "never/seen.md");
    await paint();
    expect(loop.model.error).toBeNull();
  });
});

describe("daily dump templates", () => {
  it("makes one editable dated note, keeps the template, and links back to the selected day", async () => {
    const loop = createLoop(localOnly(), root);
    const previous = "dump/2023-11-12.md";
    const today = "dump/2023-11-13.md";
    const template = "templates/Workout.md";
    const body = "# Workout — {{date}}\n\n- [ ] Warm up\n";
    const dated = "daily/2023-11-12 Workout.md";
    loop.propose({ kind: "hydrated", notes: [
      record(today, "Something today\n"), record(previous, "Something yesterday\n"), record(template, body),
    ] });
    loop.propose({ kind: "dumpOpened", path: previous });
    await settle(loop);
    const picker = () => root.querySelector<HTMLButtonElement>(".dump-template-button")!;
    const choose = () => {
      picker().click();
      return paint();
    };
    const use = () => {
      root.querySelector<HTMLFormElement>('[aria-labelledby="dump-template-title"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      return settle(loop);
    };

    await choose();
    expect(root.querySelector<HTMLInputElement>('input[name="day"]')?.value).toBe("2023-11-12");
    await use();
    expect(loop.model.openPath).toBe(dated);
    expect(loop.model.preview).toBe(false);
    expect(loop.model.notes.get(template)?.body).toBe(body);
    expect(loop.model.notes.get(today)?.body).toBe("Something today\n");
    const linked = `[[${dated}]]\n\nSomething yesterday\n`;
    expect(loop.model.notes.get(previous)?.body).toBe(linked);
    const saved = await getAll(theDb());
    expect(saved.find(note => note.path === previous)?.body).toBe(linked);
    expect(saved.find(note => note.path === dated)?.body).toBe("# Workout — 2023-11-12\n\n- [ ] Warm up\n");

    loop.propose({ kind: "edited", path: dated, body: "A completed workout" });
    await settle(loop);
    root.querySelector<HTMLButtonElement>(".backlinks button")!.click();
    await settle(loop);
    expect(loop.model.mode).toBe("dump");
    await choose();
    await use();
    expect(loop.model.openPath).toBe(dated);
    expect(loop.model.notes.get(dated)?.body).toBe("A completed workout");
    expect(loop.model.notes.get(previous)?.body).toBe(linked);
    loop.dispose();
  });
});

describe("Beeper messages", () => {
  const button = (name: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!;
  const chats = () => root.querySelectorAll<HTMLButtonElement>(".beeper-row");
  const edit = (selector: string, text: string) => {
    const field = root.querySelector<HTMLInputElement>(selector)!;
    field.value = text;
    field.dispatchEvent(new Event("input"));
  };

  it("keeps chat metadata and permissions off the web, even for a restored tab", async () => {
    const loop = await boot({ ...localOnly(), initialView: { ...emptyLocation, mode: "beeper" } }, root);
    await settle(loop);
    expect(loop.model.mode).toBe("notes");
    expect(button("Beeper")).toBeUndefined();
    loop.dispose();
  });

  it("binds drafts to rooms across tabs, submits only once and never writes to the vault", async () => {
    const sent: string[][] = [];
    let complete!: () => void;
    const loop = await boot({ ...localOnly(), beeper: {
      supported: true,
      setAlerts: async () => ({ ok: true, value: undefined }),
      messages: async () => ({ ok: true, value: { messages: [], nextOffset: null } }),
      list: async () => ({ ok: true, value: { chats: [
        { title: "Taylor", network: "Signal", roomId: "a" },
        { title: "Taylor", network: "Signal", roomId: "b" },
      ], nextOffset: null } }),
      send: async (id, text) => {
        sent.push([id, text]);
        await new Promise<void>(resolve => { complete = resolve; });
        return { ok: true, value: undefined };
      },
    } }, root);
    await settle(loop);
    button("Beeper").click();
    await settle(loop);
    expect(chats()[0]!.querySelector("small:last-child")!.textContent).toBe("a");
    chats()[0]!.click();
    await paint();
    const text = "Hello & hi\n😊";
    edit(".beeper textarea", text);
    await paint();
    button("Chats").click();
    await paint();
    chats()[1]!.click();
    await paint();
    expect(root.querySelector<HTMLTextAreaElement>(".beeper textarea")!.value).toBe("");
    expect(button("Send").disabled).toBe(true);
    edit(".beeper textarea", "   ");
    await paint();
    expect(button("Send").disabled).toBe(true);
    button("Chats").click();
    await paint();
    chats()[0]!.click();
    await paint();
    expect(root.querySelector<HTMLTextAreaElement>(".beeper textarea")!.value).toBe(text);
    const send = button("Send");
    send.click();
    send.click();
    await paint();
    expect(button("Chats").disabled).toBe(true);
    expect(sent).toEqual([["a", text]]);
    loop.propose({ kind: "modeChanged", mode: "dump" });
    await paint();
    complete();
    await settle(loop);
    button("Beeper").click();
    await settle(loop);
    expect(root.textContent).toContain("Accepted by Beeper");
    expect(chats().length).toBe(2);
    expect(root.querySelector(".beeper-thread")).toBeNull();
    chats()[0]!.click();
    await settle(loop);
    expect(button("Send").disabled).toBe(true);
    expect(loop.model.beeper.drafts.has("a")).toBe(false);
    expect(await getAll(theDb())).toEqual([]);
    loop.dispose();
  });

  it("recovers from denied access, filters paginated chats and keeps an unconfirmed draft without retrying", async () => {
    let tries = 0;
    let sends = 0;
    const loop = await boot({ ...localOnly(), beeper: {
      supported: true,
      setAlerts: async () => ({ ok: true, value: undefined }),
      messages: async () => ({ ok: true, value: { messages: [], nextOffset: null } }),
      list: async (offset) => {
        if (!tries++) return { ok: false, error: "Allow access" };
        const first = { title: "Example", network: "Signal", roomId: "a" };
        const other = { title: "Friends", network: "WhatsApp", roomId: "b", direct: false };
        return { ok: true, value: { chats: offset ? [first, other] : [first], nextOffset: offset ? null : 100 } };
      },
      send: async () => { sends++; return { ok: false, error: "Check Beeper" }; },
    } }, root);
    await settle(loop);
    button("Beeper").click();
    await settle(loop);
    expect(root.textContent).toContain("Allow access");
    button("Load chats").click();
    await settle(loop);
    edit(".beeper input", "whatsAPP");
    await paint();
    expect(chats().length).toBe(0);
    button("Load more chats").click();
    await settle(loop);
    expect(loop.model.beeper.chats.size).toBe(2);
    expect(chats().length).toBe(1);
    expect(chats()[0]!.textContent).toContain("Group");
    chats()[0]!.click();
    await paint();
    edit(".beeper textarea", "example draft");
    await paint();
    button("Send").click();
    await settle(loop);
    loop.propose({ kind: "resumed" });
    await settle(loop);
    expect(root.textContent).toContain("Check Beeper");
    expect(root.querySelector<HTMLTextAreaElement>(".beeper textarea")!.value).toBe("example draft");
    expect(sends).toBe(1);
    loop.dispose();
  });
});

describe("opening one Beeper conversation", () => {
  const people = [
    { roomId: "z", title: "Zed", network: "Signal", unreadCount: 8, messagePreview: "private preview" },
    { roomId: "a", title: "Alex", network: "Signal", direct: true },
  ];
  const row = (id: string, timestamp: number, text: string) =>
    ({ id, timestamp, text, sender: "Group member", mine: id === "two", type: "text" });
  const list = async () => ({ ok: true as const, value: { chats: people, nextOffset: null } });
  const click = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!.click();

  it("shows no activity on the list, pages only the selected room, refreshes after send and forgets on exit", async () => {
    const reads: [string, number][] = [];
    const loop = await boot({ ...localOnly(), beeper: {
      supported: true, list, setAlerts: async () => ({ ok: true, value: undefined }),
      send: async () => ({ ok: true, value: undefined }),
      messages: async (id, offset) => {
        reads.push([id, offset]);
        const current = row("two", 200, "Hi\n<img src=x>");
        return { ok: true, value: offset
          ? { messages: [current, row("one", 100, "Earlier")], nextOffset: null }
          : { messages: [row("three", 300, "Later"), current], nextOffset: 40 } };
      },
    } }, root);
    loop.propose({ kind: "modeChanged", mode: "beeper" });
    await settle(loop);
    expect(reads).toEqual([]);
    const picker = root.querySelector(".beeper-results")!;
    expect(picker.textContent).not.toContain("private preview");
    expect(picker.textContent).not.toContain("8");
    expect(picker.firstElementChild!.textContent).toContain("Alex");
    click(".beeper-row");
    await settle(loop);
    expect(reads).toEqual([["a", 0]]);
    expect(root.querySelector(".beeper-thread img")).toBeNull();
    expect(root.querySelector(".beeper-bubble.mine")!.textContent).toContain("You");
    click(".beeper-transcript button");
    await settle(loop);
    expect(reads[1]).toEqual(["a", 40]);
    expect([...root.querySelectorAll(".beeper-body")].map(b => b.textContent)).toEqual(["Earlier", "Hi\n<img src=x>", "Later"]);
    const input = root.querySelector<HTMLTextAreaElement>(".beeper textarea")!;
    input.value = "reply";
    input.dispatchEvent(new Event("input"));
    await paint();
    click(".beeper-send");
    await settle(loop);
    expect(reads[2]).toEqual(["a", 0]);
    loop.propose({ kind: "modeChanged", mode: "notes" });
    loop.propose({ kind: "modeChanged", mode: "beeper" });
    await settle(loop);
    expect(loop.model.beeper.thread).toBeNull();
    expect(root.textContent).not.toContain("Later");
    expect(reads.length).toBe(3);
    expect(await getAll(theDb())).toEqual([]);
    loop.dispose();
  });

  it("discards late results even on immediate re-entry and keeps the draft on a failed refresh", async () => {
    let resolve!: () => void;
    let attempts = 0;
    const loop = await boot({ ...localOnly(), beeper: {
      supported: true, list, setAlerts: async () => ({ ok: true, value: undefined }),
      send: async () => ({ ok: true, value: undefined }),
      messages: async () => {
        const request = ++attempts;
        if (request === 1) await new Promise<void>(done => { resolve = done; });
        if (request === 3) return { ok: false, error: "Read failed" };
        return { ok: true, value: {
          messages: [row("one", 100, request === 1 ? "Stale message" : "Fresh message")], nextOffset: null,
        } };
      },
    } }, root);
    loop.propose({ kind: "modeChanged", mode: "beeper" });
    await settle(loop);
    click(".beeper-row");
    await paint();
    loop.propose({ kind: "beeperSelect", roomId: null });
    await paint();
    click(".beeper-row");
    await paint();
    resolve();
    await settle(loop);
    expect(root.textContent).toContain("Fresh message");
    expect(root.textContent).not.toContain("Stale message");
    const input = root.querySelector<HTMLTextAreaElement>(".beeper textarea")!;
    input.value = "draft";
    input.dispatchEvent(new Event("input"));
    click(".beeper-refresh");
    await settle(loop);
    expect(root.textContent).toContain("Read failed");
    expect(input.value).toBe("draft");
    expect(root.textContent).toContain("Fresh message");
    loop.dispose();
  });
});

it("changes incoming alerts only inside the selected chat and waits for native confirmation", async () => {
  const changes: [string, boolean][] = [];
  let complete!: () => void;
  const loop = await boot({ ...localOnly(), beeper: {
    supported: true,
    list: async () => ({ ok: true, value: { chats: [
      { roomId: "a", title: "Alex", network: "Signal", alerts: false },
      { roomId: "b", title: "Alex", network: "Signal", alerts: false },
    ], nextOffset: null } }),
    messages: async () => ({ ok: true, value: { messages: [], nextOffset: null } }),
    send: async () => { throw Error("Toggling must not send"); },
    setAlerts: async (chat, enabled) => {
      changes.push([chat.roomId, enabled]);
      if (changes.length === 1) await new Promise<void>(resolve => { complete = resolve; });
      if (changes.length === 2) return { ok: false, error: "Couldn’t save this alert" };
      return { ok: true, value: undefined };
    },
  } }, root);
  loop.propose({ kind: "modeChanged", mode: "beeper" });
  await settle(loop);
  const toggle = () => root.querySelector<HTMLButtonElement>(".beeper [role=switch]");
  const open = (roomId: string | null) => loop.propose({ kind: "beeperSelect", roomId });
  expect(toggle()).toBeNull();
  open("b");
  await settle(loop);
  expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  toggle()!.click();
  toggle()!.click();
  await paint();
  expect(toggle()!.disabled).toBe(true);
  expect(changes).toEqual([["b", true]]);
  open(null);
  open("a");
  complete();
  await settle(loop);
  expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  open(null);
  await paint();
  expect(toggle()).toBeNull();
  expect(root.querySelector(".beeper-results")!.textContent).not.toContain("Alert");
  open("b");
  await settle(loop);
  expect(toggle()!.getAttribute("aria-checked")).toBe("true");
  toggle()!.click();
  await settle(loop);
  expect(root.textContent).toContain("Couldn’t save this alert");
  expect(toggle()!.getAttribute("aria-checked")).toBe("true");
  toggle()!.click();
  await settle(loop);
  expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  expect(changes).toEqual([["b", true], ["b", false], ["b", false]]);
  expect(await getAll(theDb())).toEqual([]);
  loop.dispose();
});
