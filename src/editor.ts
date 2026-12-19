// The CodeMirror adapter. It holds no decisions about what markdown should look
// like — decorate.ts owns those — only the mechanics of getting them onto the
// screen and getting edits back out.
//
// The instance is created once and handed to the loop. lit is given a stable
// container to render and never rebuilds it, which is the same rule that fixed
// the preview flash: an imperative component must outlive the paint.

import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  Annotation,
  EditorSelection,
  EditorState,
  StateEffect,
  Transaction,
  type ChangeDesc,
  type Range,
} from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { defaultKeymap, history, historyKeymap, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import {
  spansFor,
  wikilinkAt,
  type ResolveImage,
  type ResolveWikilink,
  MIN_IMAGE_WIDTH,
  resizeImageAt,
} from "./decorate.ts";
import { flipTask, taskAtMarker, type TaskRef } from "./tasks.ts";
import { taskWaiting } from "./task-meta.ts";

export interface EditorHooks {
  // Live, because an attachment can arrive while the note is open.
  readonly resolveImage: ResolveImage;
  readonly resolveWikilink: ResolveWikilink;
  readonly onEdit: (body: string, changes: ChangeDesc) => void;
  readonly onPaste: (event: ClipboardEvent, caret: number) => void;
  // A file dragged in from outside. Same destination as a paste; only the
  // gesture differs.
  readonly onDropFiles: (files: FileList, caret: number) => boolean;
  readonly onWikilink: (target: string) => void;
}

export interface EditorHandle {
  readonly caret: () => number;
  readonly dom: HTMLElement;
  readonly doc: () => string;
  // A different note gets a fresh state, so undo stops at the note boundary
  // instead of walking backwards into the one before it.
  readonly reset: (body: string) => void;
  readonly setDoc: (body: string, addToHistory?: boolean) => void;
  readonly redecorate: () => void;
  readonly focus: () => void;
  // Focus with the caret placed, which is a dispatch and therefore something
  // only the editor can do.
  readonly focusAt: (pos: number) => void;
  readonly destroy: () => void;
  // The editor's own history, for the undo and redo buttons. A phone has no
  // Ctrl+Z, and the keyboard shortcut already covers the desktop — these are
  // the same history either way, just a second gesture onto it.
  readonly undo: () => boolean;
  // The editor's own find. The browser's cannot do this job: CodeMirror only
  // puts the lines on screen into the page, so Ctrl+F in Firefox missed
  // anything further down the note and reported it as not there.
  readonly find: () => void;
  readonly redo: () => boolean;
  readonly canUndo: () => boolean;
  readonly canRedo: () => boolean;
}

// A change this file made, so the update listener can tell a pull from a
// keystroke and not report the model's own writes back to it as edits.
const fromModel = Annotation.define<boolean>();

const rebuild = StateEffect.define<null>();

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly video: boolean,
    readonly width: number | null,
  ) {
    super();
  }

  // Without this every rebuild would swap the element and the browser would
  // re-decode the picture, which is visible as a flicker while typing.
  override eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.video === this.video &&
      other.width === this.width
    );
  }

  // A resize changes only the width and alt, so the element is kept and
  // restyled rather than rebuilt — the picture does not reload or blink
  // under the pointer the moment the drag lands.
  override updateDOM(dom: HTMLElement): boolean {
    const media = dom.firstElementChild as HTMLImageElement | HTMLVideoElement | null;
    if (media === null || media.getAttribute("src") !== this.src) return false;
    if ((media.tagName === "VIDEO") !== this.video) return false;
    if (media instanceof HTMLImageElement) media.alt = this.alt;
    sizeMedia(media, this.width);
    return true;
  }

  // CodeMirror discards every event that starts inside a widget by default. The
  // drag is the one that has to get through: its own dragstart handler has a
  // branch for draggable widgets that selects the range the widget covers, and
  // its drop then deletes and reinserts in a single change. Letting the event
  // reach it is the whole of "dragging a picture moves it" (never duplicate
  // rules). Everything else still stays the widget's business — including the
  // resize handle, whose listeners are its own.
  override ignoreEvent(event: Event): boolean {
    return event.type !== "dragstart";
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("span");
    box.className = "cm-md-imagebox";
    box.appendChild(this.media());
    box.appendChild(resizeHandle(view, box));
    return box;
  }

  private media(): HTMLElement {
    // A video is still one atomic thing in the document, so it is the same
    // widget with a different element inside it.
    if (this.video) {
      const video = document.createElement("video");
      video.className = "cm-md-image cm-md-video";
      video.src = this.src;
      video.controls = true;
      // The first frame without fetching the whole clip to find it.
      video.preload = "metadata";
      video.draggable = true;
      sizeMedia(video, this.width);
      return video;
    }
    const img = document.createElement("img");
    img.className = "cm-md-image";
    img.src = this.src;
    img.alt = this.alt;
    // Draggable on purpose, and load-bearing: CodeMirror only treats a widget
    // as the thing being dragged when `event.target.draggable` is true. Without
    // it the browser drags the *picture* instead, and dropping that into a
    // contenteditable inserts its `src` — here the whole base64 data URL — as
    // text, which is what this looked like from the outside.
    img.draggable = true;
    sizeMedia(img, this.width);
    return img;
  }
}

// A set width is the size the picture is drawn at, so the 60vh height cap
// that keeps an unsized one on screen comes off — left on, it would squash a
// tall picture instead of letting it be the size that was asked for.
const sizeMedia = (media: HTMLElement, width: number | null): void => {
  media.style.width = width === null ? "" : `${width}px`;
  media.style.maxHeight = width === null ? "" : "none";
};

// The corner grip. Drag to resize, live; letting go writes the width into the
// alt as an ordinary edit, so it saves, syncs and undoes like typing.
// Double-click puts the picture back to its own size. The width is measured
// as drawn, and capped at the line it sits on, so a drag past the edge stops
// at full width instead of writing a size the column will never show.
const resizeHandle = (view: EditorView, box: HTMLElement): HTMLElement => {
  const handle = document.createElement("span");
  handle.className = "cm-md-resize";
  handle.title = "Drag to resize · double-click for original size";
  const write = (width: number | null) => {
    const change = resizeImageAt(view.state.doc.toString(), view.posAtDOM(box), width);
    if (change !== null) view.dispatch({ changes: change });
  };
  handle.addEventListener("pointerdown", (down: PointerEvent) => {
    down.preventDefault();
    down.stopPropagation();
    const media = box.firstElementChild as HTMLElement | null;
    if (media === null) return;
    handle.setPointerCapture(down.pointerId);
    const start = media.getBoundingClientRect().width;
    const line = box.closest(".cm-line") as HTMLElement | null;
    const max = Math.max(MIN_IMAGE_WIDTH, line?.clientWidth ?? Number.POSITIVE_INFINITY);
    let width: number | null = null;
    const move = (ev: PointerEvent) => {
      width = Math.round(Math.min(max, Math.max(MIN_IMAGE_WIDTH, start + ev.clientX - down.clientX)));
      sizeMedia(media, width);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      if (width !== null && width !== Math.round(start)) write(width);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
  handle.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    write(null);
  });
  return handle;
};

// Decorations and, alongside them, the ranges the editor must treat as single
// units. A picture is one thing to the reader, so it has to be one thing to the
// caret: without this, arrow keys walk invisibly through the hidden `![](...)`
// and a selection that looks like it stops above the picture actually reaches
// into it, so deleting eats a couple of characters out of the middle of the
// reference and leaves broken markdown where the image was.
class TaskWidget extends WidgetType {
  constructor(readonly task: TaskRef) { super(); }

  private get blocked(): boolean { return !this.task.done && taskWaiting(this.task); }

  override eq(other: TaskWidget): boolean {
    return this.task.marker === other.task.marker && this.task.done === other.task.done &&
      this.task.title === other.task.title && this.blocked === other.blocked;
  }

  private paint(box: HTMLInputElement): void {
    box.dataset.marker = String(this.task.marker);
    box.checked = this.task.done;
    box.disabled = this.blocked;
    box.setAttribute("aria-label", this.task.title || "Checklist item");
  }

  override updateDOM(dom: HTMLElement): boolean {
    if (!(dom instanceof HTMLInputElement)) return false;
    this.paint(dom);
    return true;
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = view.dom.ownerDocument.createElement("input");
    box.type = "checkbox";
    box.className = "cm-md-task-checkbox";
    this.paint(box);
    box.addEventListener("change", () => {
      const doc = view.state.doc.toString();
      const marker = Number(box.dataset.marker);
      const checked = doc[marker] !== " ";
      if (!view.dom.contains(box) || box.checked === checked) return;
      const next = flipTask(doc, taskAtMarker(doc, "", marker - 1));
      if (next === doc) {
        box.checked = checked;
        return;
      }
      view.dispatch({ changes: { from: marker, to: marker + 1, insert: next[marker]! }, userEvent: "input" });
    });
    return box;
  }
}

interface Built {
  readonly decorations: DecorationSet;
  readonly atomics: DecorationSet;
}

const buildDecorations = (
  view: EditorView,
  resolve: ResolveImage,
  resolveLink: ResolveWikilink,
): Built => {
  const doc = view.state.doc.toString();
  const { from, to } = view.viewport;
  const ranges: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];

  for (const span of spansFor(doc, resolve, { from, to }, resolveLink)) {
    if (span.kind === "line") {
      // Anchor to the real line start: a heading may be indented, and a line
      // decoration anywhere but position zero of the line is rejected.
      const at = view.state.doc.lineAt(span.from).from;
      ranges.push(Decoration.line({ class: span.class }).range(at));
    } else if (span.kind === "indent") {
      const at = view.state.doc.lineAt(span.from).from;
      ranges.push(
        Decoration.line({
          class: "cm-md-list",
          attributes: { style: `--md-indent: ${span.columns}ch` },
        }).range(at),
      );
    } else if (span.kind === "mark") {
      ranges.push(Decoration.mark({ class: span.class }).range(span.from, span.to));
    } else {
      // Replacement widgets keep their Markdown in the underlying document
      // and let the caret move across each marker or image as a unit.
      const widget = span.kind === "task"
        ? new TaskWidget(taskAtMarker(doc, "", span.from))
        : new ImageWidget(span.src, span.alt, span.video, span.width);
      const replace = Decoration.replace({ widget });
      ranges.push(replace.range(span.from, span.to));
      atomic.push(replace.range(span.from, span.to));
    }
  }
  return {
    decorations: Decoration.set(ranges, true),
    atomics: Decoration.set(atomic, true),
  };
};

const decorator = (hooks: EditorHooks) =>
  ViewPlugin.fromClass(
    class {
      built: Built;

      constructor(view: EditorView) {
        this.built = buildDecorations(view, hooks.resolveImage, hooks.resolveWikilink);
      }

      update(update: ViewUpdate): void {
        const forced = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(rebuild)),
        );
        if (update.docChanged || update.viewportChanged || forced) {
          this.built = buildDecorations(
            update.view,
            hooks.resolveImage,
            hooks.resolveWikilink,
          );
        }
      }
    },
    {
      decorations: (plugin) => plugin.built.decorations,
      provide: (plugin) =>
        EditorView.atomicRanges.of(
          (view) => view.plugin(plugin)?.built.atomics ?? Decoration.none,
        ),
    },
  );

// The smallest edit that turns one string into the other. CodeMirror maps the
// selection through it, so keeping the change tight is what keeps the caret
// still when the model writes underneath it.
const minimalChange = (
  previous: string,
  next: string,
): { from: number; to: number; insert: string } => {
  let head = 0;
  while (head < previous.length && head < next.length && previous[head] === next[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < previous.length - head &&
    tail < next.length - head &&
    previous[previous.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail += 1;
  }
  return {
    from: head,
    to: previous.length - tail,
    insert: next.slice(head, next.length - tail),
  };
};

export const createEditor = (hooks: EditorHooks): EditorHandle => {
  const dom = document.createElement("div");
  dom.className = "cm-host";

  const extensions = [
    history(),
    // At the top, so it is where the eye already is, and Mod-f / F3 /
    // Mod-g / Escape work as they do everywhere else.
    search({ top: true }),
    keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
    markdown(),
    EditorView.lineWrapping,
    decorator(hooks),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      // A change this file dispatched is the model catching the editor up, not
      // the other way round. Reporting it back would mark a pulled note dirty.
      if (update.transactions.some((tr) => tr.annotation(fromModel) === true)) return;
      hooks.onEdit(update.state.doc.toString(), update.changes);
    }),
    EditorView.domEventHandlers({
      paste: (event, view) => {
        hooks.onPaste(event, view.state.selection.main.head);
        return false; // a text paste is CodeMirror's business, not ours
      },
      // CodeMirror reads a dropped file with readAsText, which for an image
      // means either mojibake or — because it rejects text with consecutive
      // control characters — nothing at all. Dropping a picture did nothing
      // while pasting the same picture worked.
      drop: (event, view) => {
        const files = event.dataTransfer?.files;
        if (files === undefined || files.length === 0) return false;
        const at =
          view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
          view.state.selection.main.head;
        if (!hooks.onDropFiles(files, at)) return false;
        event.preventDefault();
        return true;
      },
      // mousedown, not click: the caret has not moved yet, so this can still see
      // where it was.
      mousedown: (event, view) => {
        const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (at === null) return false;
        const hit = wikilinkAt(view.state.doc.toString(), at);
        if (hit === null) return false;

        // One surface means a wikilink has to be both followable and editable.
        // A modifier follows it outright; otherwise the first click puts the
        // caret in, and clicking again — now from inside — follows. Nothing is
        // ever unreachable for editing, which a plain follow-on-click would make
        // the link text.
        const caret = view.state.selection.main.head;
        const inside = caret >= hit.from && caret <= hit.to;
        if (!event.metaKey && !event.ctrlKey && !inside) return false;

        event.preventDefault();
        hooks.onWikilink(hit.target);
        return true;
      },
    }),
  ];

  const view = new EditorView({ doc: "", extensions, parent: dom });

  return {
    dom,
    doc: () => view.state.doc.toString(),
    reset: (body) => {
      view.setState(EditorState.create({ doc: body, extensions }));
    },
    setDoc: (body, addToHistory = true) => {
      const previous = view.state.doc.toString();
      if (previous === body) return;
      const change = !addToHistory && body.endsWith(previous)
        ? { from: 0, insert: body.slice(0, body.length - previous.length) }
        : minimalChange(previous, body);
      const changes = view.state.changes(change);
      const { anchor, head } = view.state.selection.main;
      // Map forward, deliberately. CodeMirror's default leaves a caret sitting
      // exactly at an insertion *before* the inserted text, so typing after
      // pasting an image continued in front of the picture rather than after it.
      // Text inserted at the caret carries the caret along.
      view.dispatch({
        changes,
        selection: EditorSelection.range(changes.mapPos(anchor, 1), changes.mapPos(head, 1)),
        annotations: [fromModel.of(true), Transaction.addToHistory.of(addToHistory)],
      });
    },
    redecorate: () => {
      view.dispatch({ effects: rebuild.of(null), annotations: fromModel.of(true) });
    },
    caret: () => view.state.selection.main.head,
    focus: () => view.focus(),
    focusAt: (pos) => {
      const at = Math.max(0, Math.min(pos, view.state.doc.length));
      view.dispatch({ selection: EditorSelection.cursor(at), scrollIntoView: true });
      view.focus();
    },
    destroy: () => view.destroy(),
    // Undo reports back through the update listener like a keystroke, so the
    // model follows without any special-casing on this side.
    find: () => void openSearchPanel(view),
    undo: () => undo(view),
    redo: () => redo(view),
    canUndo: () => undoDepth(view.state) > 0,
    canRedo: () => redoDepth(view.state) > 0,
  };
};

export { minimalChange };
