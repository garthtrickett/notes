import { html, nothing } from "lit-html";
import { type Model, type Proposal } from "./model.ts";
import { canUseTemplate, templateName } from "./templates.ts";

export const dumpTemplateForm = (model: Model, propose: (p: Proposal) => void) => {
  if (model.modal?.kind !== "dumpTemplate") return nothing;
  const templates = [...model.notes.values()]
    .filter(note => !note.deleted && note.encoding === "utf8" && canUseTemplate(note.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  return html`
    <form class="task-form floating" role="dialog" aria-modal="true" aria-labelledby="dump-template-title"
      @submit=${(event: SubmitEvent) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget as HTMLFormElement);
        const day = String(fields.get("day") ?? "");
        const template = String(fields.get("template") ?? "");
        if (day && template) propose({ kind: "dumpTemplateUsed", day, template });
      }}>
      <h2 id="dump-template-title">New from template</h2>
      ${templates.length === 0
        ? html`<p>Add a Markdown note to <code>templates/</code> to use it here.</p>`
        : html`
          <label>Template
            <select id="modal-input" name="template" required>
              ${templates.map(template => html`<option value=${template.path}>${templateName(template.path)}</option>`)}
            </select>
          </label>
          <label>Daily dump date
            <input type="date" name="day" .value=${model.modal.day} required />
          </label>`}
      ${model.error ? html`<p class="task-form-error" role="alert">${model.error}</p>` : nothing}
      <div class="task-form-actions">
        <button type="button" id=${templates.length ? nothing : "modal-input"}
          @click=${() => propose({ kind: "modalClosed" })}>Cancel</button>
        ${templates.length ? html`<button type="submit">Open dated note</button>` : nothing}
      </div>
    </form>`;
};
