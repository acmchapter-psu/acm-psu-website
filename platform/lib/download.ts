/**
 * Saving archive files to the visitor's device.
 *
 * Opening a file and downloading it are different things: a browser displays
 * HTML, PDFs and images rather than saving them. Everything here is fetched
 * first and then saved as a blob, which downloads every format alike — and
 * works for files in Supabase storage, where the `download` attribute is
 * ignored because the file is on another origin.
 */
import { itemUrl } from "./api.js";
import type { ArchiveItem } from "./types.js";

/** Characters Windows, macOS or a ZIP path would not accept in a name. */
export function safeFileName(name: string): string {
  const clean = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return clean || "file";
}

/** External links point at someone else's site; there is no file to save. */
export function isDownloadable(item: ArchiveItem): boolean {
  return !item.external_url && Boolean(item.site_path || item.storage_path);
}

/** The item's title, with the extension of the file behind it. */
export function downloadName(item: ArchiveItem): string {
  const name = safeFileName(item.name);
  const path = (item.site_path || item.storage_path || "").split(/[?#]/)[0]!;
  const format = (item.format ?? "").toLowerCase();
  const extension =
    path.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase() ??
    // A site path ending in "/" is a page: the server answers with index.html.
    (item.site_path && path.endsWith("/")
      ? "html"
      : /^[a-z0-9]{1,8}$/.test(format)
        ? format
        : "");
  if (!extension || name.toLowerCase().endsWith(`.${extension}`)) return name;
  return `${name}.${extension}`;
}

/**
 * Points a page's own links and images back at the website. "/assets/logo.png"
 * means nothing once the page is a file in somebody's Downloads folder.
 * Only real tags are touched, so escaped code samples in lessons stay as is.
 */
export function absolutizeHtml(html: string, pageUrl: string): string {
  return html.replace(/<[a-z][^>]*>/gi, (tag) =>
    tag.replace(
      /(\s(?:src|href|poster)=)(["'])(.*?)\2/gi,
      (whole, attribute: string, quote: string, value: string) => {
        if (!value || /^(#|\/\/|[a-z][a-z0-9+.-]*:)/i.test(value)) return whole;
        try {
          return `${attribute}${quote}${new URL(value, pageUrl).href}${quote}`;
        } catch {
          return whole;
        }
      },
    ),
  );
}

export async function fetchItem(item: ArchiveItem): Promise<Blob> {
  const url = await itemUrl(item);
  if (!url || url === "#") throw new Error("This file is not available.");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}).`);
  if (item.site_path && /\.html?$/i.test(downloadName(item))) {
    const html = absolutizeHtml(await response.text(), response.url);
    return new Blob([html], { type: "text/html" });
  }
  return response.blob();
}

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking immediately cancels the download in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/* ---------------------------------------------------------------------- zip */

export interface ZipEntry {
  path: string;
  data: Uint8Array<ArrayBuffer>;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP with no compression. PDFs, images and Office files are compressed
 * already, so this saves a dependency at next to no cost in size.
 */
export function buildZip(entries: ZipEntry[], now = new Date()): Blob {
  const time =
    (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date =
    ((now.getFullYear() - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();

  const files: Uint8Array<ArrayBuffer>[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  const used = new Set<string>();
  let offset = 0;
  let directorySize = 0;

  for (const entry of entries) {
    // Two records may share a title; neither may overwrite the other.
    let path = entry.path;
    for (let n = 2; used.has(path.toLowerCase()); n++) {
      path = entry.path.replace(/(\.[^./]+)?$/, (ext) => ` (${n})${ext}`);
    }
    used.add(path.toLowerCase());

    const name = new TextEncoder().encode(path);
    const size = entry.data.length;

    // The fields the local and central headers have in common.
    const shared = new DataView(new ArrayBuffer(26));
    shared.setUint16(0, 20, true); // version needed
    shared.setUint16(2, 0x0800, true); // names are UTF-8
    shared.setUint16(4, 0, true); // stored, not compressed
    shared.setUint16(6, time, true);
    shared.setUint16(8, date, true);
    shared.setUint32(10, crc32(entry.data), true);
    shared.setUint32(14, size, true);
    shared.setUint32(18, size, true);
    shared.setUint16(22, name.length, true);
    const common = new Uint8Array(shared.buffer);

    const local = new Uint8Array(30 + name.length);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true);
    local.set(common, 4);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const view = new DataView(central.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true); // version made by
    central.set(common, 6);
    view.setUint32(42, offset, true);
    central.set(name, 46);

    files.push(local, entry.data);
    directory.push(central);
    offset += local.length + size;
    directorySize += central.length;
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);

  return new Blob([...files, ...directory, end.buffer], {
    type: "application/zip",
  });
}

/**
 * Saves several items as one ZIP and returns how many could not be fetched.
 * One missing file should not cost the visitor the rest of them.
 */
export async function saveZip(
  items: { item: ArchiveItem; folder: string[] }[],
  name: string,
): Promise<number> {
  const results: (ZipEntry | null)[] = new Array(items.length).fill(null);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      const { item, folder } = items[index]!;
      try {
        const blob = await fetchItem(item);
        results[index] = {
          path: [...folder.map(safeFileName), downloadName(item)].join("/"),
          data: new Uint8Array(await blob.arrayBuffer()),
        };
      } catch {
        /* counted below */
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);

  const entries = results.filter((entry) => entry !== null);
  if (entries.length) saveBlob(buildZip(entries), `${safeFileName(name)}.zip`);
  return items.length - entries.length;
}
