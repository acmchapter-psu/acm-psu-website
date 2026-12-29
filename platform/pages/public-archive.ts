/**
 * The public digital archive, across every project.
 *
 * The per-project archive pages already in the repository keep working and are
 * untouched. This adds what a static manifest cannot: one place to search
 * everything the club has ever published, with folders, filters, previews and
 * a grid or list view.
 *
 * Only rows the archive policies allow are ever returned — anonymous visitors
 * see published public items, signed-in members additionally see internal
 * ones. The browser is not deciding that; the database is.
 */
import { h, render } from "../lib/dom.js";
import { isConfigured, supabase } from "../lib/supabase.js";
import { archiveDate, fileSize } from "../lib/format.js";
import {
  itemUrl,
  archiveItems,
  archiveFolders,
  projects,
  archiveCategories,
} from "../lib/api.js";
import type {
  ArchiveFolder,
  ArchiveItem,
  ArchiveCategory,
  Project,
} from "../lib/types.js";
import { svgIcon, type IconName } from "../lib/file-icons.js";
import {
  downloadName,
  fetchItem,
  isDownloadable,
  saveBlob,
  saveZip,
} from "../lib/download.js";
import { toast } from "../lib/ui.js";

/**
 * Which icon an item gets. The format and mime type say what the file is; the
 * category and the human kind label ('PDF cheat sheet', 'Slide deck') say what
 * it is *for*, which is usually the more useful thing to show.
 */
function iconName(item: ArchiveItem): IconName {
  if (item.kind === "link") return "link";

  const format = `${item.format ?? ""} ${item.mime_type ?? ""}`.toLowerCase();
  const category = item.category ?? "";
  const label = `${item.kind_label ?? ""} ${item.name}`.toLowerCase();

  if (
    format.includes("image") ||
    format.includes("png") ||
    format.includes("jpg") ||
    format.includes("jpeg") ||
    format.includes("svg") ||
    format.includes("webp") ||
    category === "poster" ||
    category === "photography" ||
    category === "branding"
  )
    return "image";
  if (
    format.includes("video") ||
    format.includes("mp4") ||
    format.includes("mov")
  )
    return "video";
  if (
    format.includes("zip") ||
    format.includes("tar") ||
    format.includes("rar")
  )
    return "zip";
  if (category === "source-code") return "code";
  if (format.includes("html") || item.kind === "embed") return "web";

  if (
    category === "presentation" ||
    format.includes("ppt") ||
    /slide|deck|presentation/.test(label)
  )
    return "slides";
  if (/cheat sheet|checklist|quick reference/.test(label)) return "list";
  if (/template/.test(label)) return "template";
  if (category === "report" || category === "results" || /report/.test(label))
    return "report";

  return "doc";
}

function icon(item: ArchiveItem): string {
  return svgIcon(iconName(item));
}

function badge(item: ArchiveItem): string {
  if (item.kind === "link") return "LINK";
  return (
    item.format ??
    item.mime_type?.split("/").pop() ??
    "FILE"
  ).toUpperCase();
}

async function start(): Promise<void> {
  const host = document.getElementById("archive-browser");
  if (!host) return;

  if (!isConfigured || !supabase) {
    render(
      host,
      h(
        "p",
        { class: "mono-meta dim-text" },
        "ARCHIVE INDEX UNAVAILABLE — browse the per-project archives from the projects page.",
      ),
    );
    return;
  }

  const [allProjects, allFolders, categories] = await Promise.all([
    projects(),
    archiveFolders(),
    archiveCategories(),
  ]);

  const projectTitle = new Map(
    allProjects.map((p: Project) => [p.id, p.title]),
  );
  const folderName = new Map(
    allFolders.map((f: ArchiveFolder) => [f.id, f.name]),
  );

  let search = "";
  let projectFilter = "";
  let categoryFilter = "";
  let folderId: string | null | undefined = undefined; // undefined = every item
  let gridView = false;
  // What is on screen, which is what "download all" saves.
  let shownItems: ArchiveItem[] = [];
  let shownFolders: ArchiveFolder[] = [];

  const listHost = h("div", { class: "browser-list" });
  const crumbs = h("nav", {
    class: "browser-crumbs",
    "aria-label": "Archive location",
  });
  const countLabel = h("span", { class: "mono-meta dim-text" });

  async function open(item: ArchiveItem): Promise<void> {
    const url = await itemUrl(item);
    if (url)
      window.open(url, item.kind === "link" ? "_blank" : "_self", "noopener");
  }

  /** Disables a button while its download is being fetched. */
  async function whileBusy(
    button: HTMLButtonElement,
    work: () => Promise<void>,
  ): Promise<void> {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await work();
    } catch {
      toast("The download failed. Please try again.", "err");
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  function downloadButton(
    name: string,
    work: () => Promise<void>,
  ): HTMLButtonElement {
    const button = h(
      "button",
      {
        type: "button",
        class: "browser-download",
        "aria-label": `Download ${name}`,
        onclick: () => void whileBusy(button, work),
      },
      h("span", { class: "icon", html: svgIcon("download") }),
      h("span", { class: "browser-download-label" }, "DOWNLOAD"),
    );
    return button;
  }

  /** Folder names leading to an item, starting below `root` when given. */
  function folderTrail(item: ArchiveItem, root?: string): string[] {
    const trail: string[] = [];
    let id = item.folder_id;
    while (id && id !== root) {
      const folder = allFolders.find((f: ArchiveFolder) => f.id === id);
      if (!folder) break;
      trail.unshift(folder.name);
      id = folder.parent_id;
    }
    return trail;
  }

  /** Every item in a folder and in the folders below it. */
  async function itemsWithin(folder: ArchiveFolder): Promise<ArchiveItem[]> {
    const children = allFolders.filter(
      (f: ArchiveFolder) => f.parent_id === folder.id,
    );
    const lists = await Promise.all([
      archiveItems({ folderId: folder.id }),
      ...children.map(itemsWithin),
    ]);
    return lists.flat();
  }

  async function downloadZip(
    items: ArchiveItem[],
    name: string,
    folderOf: (item: ArchiveItem) => string[],
  ): Promise<void> {
    const files = items.filter(isDownloadable);
    if (!files.length) {
      toast("There are no files to download here.", "err");
      return;
    }
    const failed = await saveZip(
      files.map((item) => ({ item, folder: folderOf(item) })),
      name,
    );
    if (failed) {
      toast(
        `${failed} of ${files.length} files could not be downloaded.`,
        "err",
      );
    }
  }

  async function downloadShown(): Promise<void> {
    const nested = await Promise.all(shownFolders.map(itemsWithin));
    // At the top level the list already includes what is inside the folders.
    const unique = new Map(
      [...shownItems, ...nested.flat()]
        .filter((item) => !categoryFilter || item.category === categoryFilter)
        .map((item) => [item.id, item]),
    );
    const here = folderId ?? undefined;
    const name =
      (here && folderName.get(here)) ||
      projectTitle.get(projectFilter) ||
      "ACM PSU Archive";
    await downloadZip([...unique.values()], name, (item) => {
      const project = item.project_id && projectTitle.get(item.project_id);
      const trail = folderTrail(item, here);
      return !here && !projectFilter && project ? [project, ...trail] : trail;
    });
  }

  async function draw(): Promise<void> {
    render(
      listHost,
      h("div", { class: "loading-state mono-meta" }, "LOADING…"),
    );

    const items = await archiveItems({
      ...(projectFilter ? { projectId: projectFilter } : {}),
      ...(folderId !== undefined ? { folderId } : {}),
      ...(search ? { search } : {}),
    });

    const visible = categoryFilter
      ? items.filter((item: ArchiveItem) => item.category === categoryFilter)
      : items;

    // Folders belonging to the current location, so the browser can be walked.
    const childFolders = allFolders.filter(
      (folder: ArchiveFolder) =>
        (!projectFilter || folder.project_id === projectFilter) &&
        (folderId === undefined
          ? folder.parent_id === null
          : folder.parent_id === (folderId ?? null)) &&
        !search,
    );

    render(
      crumbs,
      h(
        "button",
        {
          type: "button",
          onclick: () => {
            folderId = undefined;
            void draw();
          },
        },
        "ARCHIVE",
      ),
      folderId
        ? [
            h("span", { "aria-hidden": "true" }, "/"),
            h("span", { class: "accent-text" }, folderName.get(folderId) ?? ""),
          ]
        : null,
    );

    shownItems = visible;
    shownFolders = childFolders;
    downloadAllButton.hidden =
      !childFolders.length && !visible.some(isDownloadable);

    countLabel.textContent = `${visible.length} RECORD${visible.length === 1 ? "" : "S"}`;

    if (!childFolders.length && !visible.length) {
      render(
        listHost,
        h(
          "div",
          { class: "empty-state" },
          h("span", { class: "mono-meta" }, "NO RECORDS"),
          h(
            "p",
            search
              ? "Nothing matches that search."
              : "Nothing published here yet.",
          ),
        ),
      );
      return;
    }

    render(
      listHost,
      childFolders.map((folder: ArchiveFolder) =>
        h(
          "div",
          { class: "browser-item" },
          h(
            "button",
            {
              type: "button",
              class: "browser-row",
              onclick: () => {
                folderId = folder.id;
                void draw();
              },
            },
            h(
              "div",
              { class: "fname" },
              h("span", { class: "icon", html: svgIcon("folder") }),
              h("span", folder.name),
            ),
            h("span", { class: "fcell" }, "DIR"),
            h(
              "span",
              { class: "fcell col-hide" },
              folder.project_id
                ? (projectTitle.get(folder.project_id) ?? "")
                : "",
            ),
            h(
              "span",
              { class: "fcell col-hide" },
              folder.section.toUpperCase(),
            ),
            h("span", { class: "file-act" }, "→"),
          ),
          downloadButton(folder.name, async () =>
            downloadZip(await itemsWithin(folder), folder.name, (item) =>
              folderTrail(item, folder.id),
            ),
          ),
        ),
      ),

      visible.map((item: ArchiveItem) =>
        h(
          "div",
          { class: "browser-item" },
          h(
            "button",
            {
              type: "button",
              class: "browser-row",
              onclick: () => void open(item),
            },
            h(
              "div",
              { class: "fname" },
              h("span", { class: "icon", html: icon(item) }),
              h("span", item.name),
            ),
            h("span", { class: "fcell" }, badge(item)),
            h(
              "span",
              { class: "fcell col-hide" },
              item.project_id ? (projectTitle.get(item.project_id) ?? "") : "",
            ),
            h(
              "span",
              { class: "fcell col-hide" },
              item.size_label ?? fileSize(item.size_bytes),
            ),
            h("span", { class: "file-act" }, "›"),
          ),
          isDownloadable(item)
            ? downloadButton(item.name, async () =>
                saveBlob(await fetchItem(item), downloadName(item)),
              )
            : null,
        ),
      ),
    );
  }

  const searchInput = h("input", {
    type: "search",
    placeholder: "Search the archive…",
    "aria-label": "Search the archive",
  }) as HTMLInputElement;

  let timer = 0;
  searchInput.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      search = searchInput.value.trim();
      if (search) folderId = undefined;
      void draw();
    }, 250);
  });

  const projectSelect = h(
    "select",
    { "aria-label": "Filter by project" },
    h("option", { value: "" }, "All projects"),
    allProjects.map((p: Project) => h("option", { value: p.id }, p.title)),
  ) as HTMLSelectElement;
  projectSelect.addEventListener("change", () => {
    projectFilter = projectSelect.value;
    folderId = undefined;
    void draw();
  });

  const categorySelect = h(
    "select",
    { "aria-label": "Filter by category" },
    h("option", { value: "" }, "All categories"),
    categories.map((c: ArchiveCategory) =>
      h("option", { value: c.slug }, c.label),
    ),
  ) as HTMLSelectElement;
  categorySelect.addEventListener("change", () => {
    // Filtering is a question about the whole archive, not about the folder
    // that happens to be open — otherwise picking a category inside a folder
    // silently hides every match that lives anywhere else.
    categoryFilter = categorySelect.value;
    if (categoryFilter) folderId = undefined;
    void draw();
  });

  const downloadAllButton = h(
    "button",
    {
      type: "button",
      class: "btn-ghost",
      hidden: true,
      onclick: () => void whileBusy(downloadAllButton, downloadShown),
    },
    "DOWNLOAD ALL",
  ) as HTMLButtonElement;

  const viewButton = h(
    "button",
    { type: "button", class: "btn-ghost" },
    "GRID",
  );
  viewButton.addEventListener("click", () => {
    gridView = !gridView;
    listHost.classList.toggle("is-grid", gridView);
    viewButton.textContent = gridView ? "LIST" : "GRID";
  });

  render(
    host,
    h(
      "div",
      { class: "browser-toolbar" },
      searchInput,
      projectSelect,
      categorySelect,
      viewButton,
      downloadAllButton,
      countLabel,
    ),
    crumbs,
    listHost,
  );

  await draw();
}

void start().catch(() => {
  const host = document.getElementById("archive-browser");
  if (host) {
    render(
      host,
      h(
        "p",
        { class: "mono-meta dim-text" },
        "ARCHIVE INDEX UNAVAILABLE — the per-project archives are still browsable.",
      ),
    );
  }
});
