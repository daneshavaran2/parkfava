/**
 * Reads the bulk company workbook (public/templates/companies-template.xlsx)
 * and turns it into a plan of company/product writes. Pure: no network, no
 * React — ExcelImporter.tsx shows the plan and carries it out.
 *
 * Lives under src/components because it has to carry the Persian sheet and
 * column names it matches on (scripts/lint-i18n.ts allows those only here).
 * An .xlsx is a zip of XML, so JSZip (already a dependency) is enough.
 */
import type JSZip from "jszip";
import type { ExhibitionCompany, ExhibitionProduct } from "@/lib/exhibition-api";

export type Sheets = Map<string, string[][]>;
type XmlParser = (xml: string) => Document;

const SHEET_COMPANIES = "شرکت‌ها";
const SHEET_PRODUCTS = "محصولات";
const SHEET_LISTS = "فهرست‌ها";

/* ============ xlsx reading ============ */

const byTag = (node: Document | Element, tag: string) =>
  Array.from(node.getElementsByTagNameNS("*", tag)) as Element[];

/** Text of a <si>/<is>, skipping phonetic runs. */
function richText(el: Element): string {
  return byTag(el, "t")
    .filter((t) => (t.parentNode as Element | null)?.localName !== "rPh")
    .map((t) => t.textContent ?? "")
    .join("");
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/[^A-Z]/gi, "").toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

export async function readWorkbook(zip: JSZip, parseXml: XmlParser): Promise<Sheets> {
  const read = async (path: string) => {
    const entry = zip.file(path);
    return entry ? parseXml(await entry.async("string")) : null;
  };
  const workbook = await read("xl/workbook.xml");
  const rels = await read("xl/_rels/workbook.xml.rels");
  if (!workbook || !rels) throw new Error("این فایل یک اکسل معتبر (xlsx) نیست.");

  const targets = new Map(
    byTag(rels, "Relationship").map((r) => [r.getAttribute("Id"), r.getAttribute("Target") ?? ""]),
  );
  const stringsDoc = await read("xl/sharedStrings.xml");
  const shared = stringsDoc ? byTag(stringsDoc, "si").map(richText) : [];

  const sheets: Sheets = new Map();
  for (const s of byTag(workbook, "sheet")) {
    const relId = Array.from(s.attributes).find((a) => a.localName === "id")?.value ?? null;
    const target = targets.get(relId);
    if (!target) continue;
    const doc = await read(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    if (!doc) continue;
    const rows: string[][] = [];
    byTag(doc, "row").forEach((row, i) => {
      const r = Number(row.getAttribute("r")) || i + 1;
      const cells: string[] = [];
      byTag(row, "c").forEach((c, j) => {
        const ref = c.getAttribute("r");
        const type = c.getAttribute("t");
        const raw = byTag(c, "v")[0]?.textContent ?? "";
        let value = raw;
        if (type === "s") value = shared[Number(raw)] ?? "";
        else if (type === "inlineStr") value = richText(c);
        else if (type === "e") value = "";
        cells[ref ? columnIndex(ref) : j] = value.trim();
      });
      rows[r - 1] = Array.from(cells, (v) => v ?? "");
    });
    sheets.set(s.getAttribute("name") ?? "", Array.from(rows, (v) => v ?? []));
  }
  return sheets;
}

/* ============ value cleaning ============ */

/** Ignores spacing, ZWNJ, Arabic/Persian letter variants and punctuation —
 *  the same folding as normName() in scripts/lib/company-match.ts. */
export function foldName(s: string | null | undefined): string {
  return (s ?? "")
    .replace(/[\u200c\u200e\u200f\s]/g, "")
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[آأ]/g, "ا")
    .replace(/[()«»"'.,،]/g, "")
    .toLowerCase();
}

function latinDigits(s: string): string {
  return s
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/٫/g, ".");
}

export function slugify(nameEn: string, used: Set<string>): string {
  const base =
    nameEn
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "company";
  let slug = base;
  for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
  used.add(slug);
  return slug;
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "";

/* ============ columns ============ */

type Kind = "text" | "int" | "year" | "lat" | "lng" | "url";
type Column = { header: string; field: string; kind: Kind; max?: number };
const column = (header: string, field: string, kind: Kind = "text", max = 4000): Column => ({
  header, field, kind, max,
});

// `max` mirrors companyPatchSchema / productWriteSchema on the server.
const COMPANY_COLUMNS: Column[] = [
  column("نام انگلیسی", "name_en", "text", 255),
  column("شهر", "city", "text", 120),
  column("سال تأسیس (شمسی)", "founded_at", "year"),
  column("شعار", "tagline"),
  column("معرفی کوتاه", "intro"),
  column("توضیحات کامل", "description"),
  column("معرفی محصولات دانش‌بنیان", "knowledge_products_intro"),
  column("پتانسیل صادرات", "export_potential"),
  column("بنیان‌گذاران", "founders"),
  column("نیروی تمام‌وقت", "headcount_full_time", "int"),
  column("نیروی پاره‌وقت", "headcount_part_time", "int"),
  column("آدرس وبسایت", "website", "url", 1000),
  column("ایمیل شرکت / ایمیل رسمی نماینده", "email", "text", 255),
  column("تلفن شرکت", "phone", "text", 80),
  column("آدرس", "address"),
  column("عرض جغرافیایی", "latitude", "lat"),
  column("طول جغرافیایی", "longitude", "lng"),
  column("لینکدین", "linkedin_url", "url", 1000),
  column("لینک کاتالوگ", "catalog_url", "url", 1000),
  column("لینک ویدیو", "video_url", "url", 1000),
  column("شعار انگلیسی", "tagline_en"),
  column("شهر انگلیسی", "city_en", "text", 120),
  column("بنیان‌گذاران انگلیسی", "founders_en"),
  column("آدرس انگلیسی", "address_en"),
  column("معرفی کوتاه انگلیسی", "intro_en"),
  column("توضیحات کامل انگلیسی", "description_en"),
  column("محصولات دانش‌بنیان انگلیسی", "knowledge_products_intro_en"),
  column("پتانسیل صادرات انگلیسی", "export_potential_en"),
];

const PRODUCT_COLUMNS: Column[] = [
  column("نام انگلیسی محصول", "name_en", "text", 255),
  column("توضیح محصول", "description"),
  column("توضیح انگلیسی محصول", "description_en"),
  column("لینک محصول", "link_url", "url", 1000),
  column("لینک ویدیو", "video_url", "url", 1000),
  column("لینک کاتالوگ", "catalog_url", "url", 1000),
];

type Values = Record<string, string | number>;

function convert(col: Column, raw: string, errors: string[]): string | number | undefined {
  if (raw === "") return undefined;
  const bad = (why: string) => {
    errors.push(`«${col.header}»: ${why}`);
    return undefined;
  };
  if (col.kind === "text" || col.kind === "url") {
    if (raw.length > col.max!) return bad(`بیشتر از ${col.max} نویسه است`);
    if (col.kind === "url" && /^\s*(javascript|vbscript|data|file):/i.test(raw)) return bad("لینک مجاز نیست");
    return raw;
  }
  const n = Number(latinDigits(raw));
  if (!Number.isFinite(n)) return bad(`«${raw}» عدد نیست`);
  if (col.kind === "int") return Number.isInteger(n) && n >= 0 ? n : bad("باید عدد صحیح و مثبت باشد");
  if (col.kind === "year") {
    if (!Number.isInteger(n) || n < 1300 || n > 1450) return bad("باید سال شمسی چهار رقمی باشد");
    // A day that falls inside Jalali year n whatever the leap cycle; 1 January
    // of n+621 would still be Dey of the previous year.
    return `${n + 621}-03-22`;
  }
  const max = col.kind === "lat" ? 90 : 180;
  return Math.abs(n) <= max ? n : bad("خارج از محدوده است");
}

/* ============ planning ============ */

export type CompanyPlan = {
  row: number;
  name: string;
  company_id: string;
  existing: ExhibitionCompany | null;
  values: Values;
  publish: boolean;
  logoFile: string;
  errors: string[];
};
export type ProductPlan = {
  row: number;
  companyName: string;
  company_id: string;
  name: string;
  values: Values;
  imageFile: string;
  errors: string[];
};
export type ImportPlan = { companies: CompanyPlan[]; products: ProductPlan[]; hasLoginData: boolean };

type TableRow = { row: number; get: (header: string) => string };

/** Finds the header row by `key` in the first 10 rows; returns the non-empty rows under it. */
function table(rows: string[][] | undefined, key: string): TableRow[] | null {
  if (!rows) return null;
  const at = rows.slice(0, 10).findIndex((r) => r.some((c) => foldName(c) === foldName(key)));
  if (at < 0) return null;
  const index = new Map<string, number>();
  rows[at].forEach((h, i) => {
    if (h && !index.has(foldName(h))) index.set(foldName(h), i);
  });
  return rows.slice(at + 1).flatMap((cells, i) =>
    cells.some((c) => c !== "")
      ? [{ row: at + 2 + i, get: (h: string) => cells[index.get(foldName(h)) ?? -1] ?? "" }]
      : [],
  );
}

function findSheet(sheets: Sheets, name: string) {
  for (const [k, v] of sheets) if (foldName(k) === foldName(name)) return v;
  return undefined;
}

export function planImport(
  sheets: Sheets,
  existing: ExhibitionCompany[],
  parks: { park_id: string; name: string }[],
): ImportPlan {
  const companyRows = table(findSheet(sheets, SHEET_COMPANIES), "نام شرکت");
  if (!companyRows) throw new Error("برگه‌ی «شرکت‌ها» یا ستون «نام شرکت» پیدا نشد. از فایل الگو استفاده کنید.");
  const productRows = table(findSheet(sheets, SHEET_PRODUCTS), "نام محصول") ?? [];
  const lists = table(findSheet(sheets, SHEET_LISTS), "کد دسته") ?? [];

  const categories = new Map(lists.map((l) => [foldName(l.get("دسته‌بندی")), l.get("کد دسته")]));
  const parkIds = new Set(parks.map((p) => p.park_id));
  const parkByName = new Map(
    lists.filter((l) => parkIds.has(l.get("کد پارک"))).map((l) => [foldName(l.get("پارک")), l.get("کد پارک")]),
  );
  parks.forEach((p) => parkByName.set(foldName(p.name), p.park_id));

  const usedIds = new Set(existing.map((c) => c.company_id));
  const seen = new Set<string>();
  const claimed = new Set<string>();
  let hasLoginData = false;

  const companies = companyRows.map(({ row, get }): CompanyPlan => {
    const errors: string[] = [];
    const name = get("نام شرکت");
    const key = foldName(name);
    const nameEn = get("نام انگلیسی");
    if (get("شناسه ملی") || get("شماره تماس مدیرعامل")) hasLoginData = true;

    if (!name) errors.push("«نام شرکت» خالی است");
    else if (name.length > 255) errors.push("«نام شرکت»: بیشتر از 255 نویسه است");
    else if (seen.has(key)) errors.push("نام این شرکت در فایل تکراری است");
    seen.add(key);

    const match =
      (key && existing.find((c) => foldName(c.name) === key)) ||
      (nameEn && existing.find((c) => c.name_en && foldName(c.name_en) === foldName(nameEn))) ||
      null;
    if (match && !errors.length) {
      if (claimed.has(match.company_id)) errors.push(`ردیف دیگری هم با شرکت «${match.name}» یکی است`);
      claimed.add(match.company_id);
    }

    const values: Values = {};
    for (const col of COMPANY_COLUMNS) {
      const v = convert(col, get(col.header), errors);
      if (v !== undefined) values[col.field] = v;
    }
    if (isEmpty(values.latitude) !== isEmpty(values.longitude))
      errors.push("طول و عرض جغرافیایی باید با هم وارد شوند");

    const category = get("دسته‌بندی");
    if (category) {
      const id = categories.get(foldName(category));
      if (id) values.category = id;
      else errors.push(`دسته‌بندی «${category}» در فهرست نیست`);
    }
    const park = get("پارک");
    if (park) {
      const id = parkByName.get(foldName(park));
      if (id) values.park_id = id;
      else errors.push(`پارک «${park}» در سایت نیست`);
    }
    // Required only for a new company: an update may fill in a few cells.
    if (!match) {
      for (const h of ["نام انگلیسی", "دسته‌بندی", "پارک", "معرفی کوتاه"])
        if (!get(h)) errors.push(`«${h}» خالی است`);
    }
    const status = get("وضعیت انتشار");
    const publish = foldName(status) === foldName("منتشر شود");
    if (status && !publish && foldName(status) !== foldName("پیش‌نویس"))
      errors.push(`وضعیت انتشار «${status}» شناخته نشد`);

    return {
      row, name, existing: match, values, publish, errors,
      logoFile: get("نام فایل لوگو"),
      company_id: match ? match.company_id : errors.length ? "" : slugify(nameEn, usedIds),
    };
  });

  const seenProducts = new Set<string>();
  const products = productRows.map(({ row, get }): ProductPlan => {
    const errors: string[] = [];
    const companyName = get("نام شرکت");
    const name = get("نام محصول");
    const key = foldName(companyName);
    const owner = key ? companies.find((c) => foldName(c.name) === key) : undefined;
    const inDb = key ? existing.find((c) => foldName(c.name) === key) : undefined;
    if (!companyName) errors.push("«نام شرکت» خالی است");
    else if (!owner && !inDb) errors.push(`شرکت «${companyName}» پیدا نشد`);
    else if (owner?.errors.length) errors.push(`ردیف شرکت «${companyName}» خطا دارد`);
    if (!name) errors.push("«نام محصول» خالی است");
    else if (name.length > 255) errors.push("«نام محصول»: بیشتر از 255 نویسه است");
    else if (seenProducts.has(`${key}|${foldName(name)}`)) errors.push("این محصول در فایل تکراری است");
    seenProducts.add(`${key}|${foldName(name)}`);

    const values: Values = {};
    for (const col of PRODUCT_COLUMNS) {
      const v = convert(col, get(col.header), errors);
      if (v !== undefined) values[col.field] = v;
    }
    return {
      row, companyName, name, values, errors,
      imageFile: get("نام فایل تصویر"),
      company_id: owner?.company_id || inDb?.company_id || "",
    };
  });

  return { companies, products, hasLoginData };
}

/* ============ write payloads ============ */

/** Only the values that may be written: all of them, or just those the live row lacks. */
function changes(values: Values, live: object | null, overwrite: boolean): Values {
  const current = (live ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(values).filter(([k]) => !live || overwrite || isEmpty(current[k])),
  );
}

/** Input for saveAdminCompany, or null when there is nothing to change. */
export function companyPayload(
  plan: CompanyPlan,
  opts: { overwrite: boolean; logoUrl?: string; sortOrder: number },
): Record<string, unknown> | null {
  const values = opts.logoUrl ? { ...plan.values, logo_url: opts.logoUrl } : plan.values;
  const patch: Record<string, unknown> = changes(values, plan.existing, opts.overwrite);
  const live = plan.existing;
  if (!live) {
    return {
      ...patch,
      company_id: plan.company_id,
      name: plan.name,
      status: plan.publish ? "approved" : "draft",
      is_active: true,
      sort_order: opts.sortOrder,
    };
  }
  // A half-filled pair in the database must not be mixed with the file's.
  if (!opts.overwrite && !(isEmpty(live.latitude) && isEmpty(live.longitude))) {
    delete patch.latitude;
    delete patch.longitude;
  }
  if (!Object.keys(patch).length) return null;
  // saveAdminCompany always writes both coordinates, as null when they are
  // missing from the input — so the live ones have to be sent back.
  return {
    latitude: live.latitude ?? null,
    longitude: live.longitude ?? null,
    ...patch,
    company_id: live.company_id,
    name: live.name,
  };
}

/** Input for upsertExhibitionProduct, or null when there is nothing to change. */
export function productPayload(
  plan: ProductPlan,
  live: ExhibitionProduct | null,
  opts: { overwrite: boolean; imageUrl?: string; sortOrder: number },
): Record<string, unknown> | null {
  const values = opts.imageUrl ? { ...plan.values, image_url: opts.imageUrl } : plan.values;
  const patch = changes(values, live, opts.overwrite);
  if (!live) return { ...patch, company_id: plan.company_id, name: plan.name, sort_order: opts.sortOrder };
  if (!Object.keys(patch).length) return null;
  return { ...patch, id: live.id, company_id: plan.company_id, name: live.name };
}
