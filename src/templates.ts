const TEMPLATE_FOLDER = "templates/";

export const isTemplatePath = (path: string): boolean => path.startsWith(TEMPLATE_FOLDER);

export const templateName = (path: string): string => path.slice(TEMPLATE_FOLDER.length, -".md".length);

export const canUseTemplate = (path: string): boolean =>
  isTemplatePath(path) && path.endsWith(".md") && !/[\[\]\r\n]/.test(path) &&
  templateName(path).split("/").every(part => part.trim() !== "" && part !== "." && part !== "..");

export const datedTemplatePath = (path: string, day: string): string | null => {
  if (!canUseTemplate(path) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== day) return null;
  const name = templateName(path);
  const slash = name.lastIndexOf("/") + 1;
  return `daily/${name.slice(0, slash)}${day} ${name.slice(slash)}.md`;
};
