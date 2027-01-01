import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQueryClient } from "@tanstack/react-query";
import JSZip from "jszip";
import {
  fetchExhibitionCompany,
  uploadExhibitionAsset,
  type ExhibitionCompany,
  type ExhibitionProduct,
} from "@/lib/exhibition-api";
import {
  listAdminCompanies,
  saveAdminCompany,
  upsertExhibitionProduct,
} from "@/lib/exhibition-api.functions";
import { fetchParks } from "@/lib/parks-api";
import { FileUploadZone } from "@/components/admin/FileUploadZone";
import {
  companyPayload,
  foldName,
  planImport,
  productPayload,
  readWorkbook,
  type ImportPlan,
} from "@/components/admin/company-excel";

const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
type Images = Map<string, JSZip.JSZipObject>;
type LogLine = { type: "ok" | "warn" | "err"; text: string };

const baseName = (path: string) => (path.split(/[\\/]/).pop() ?? "").trim().toLowerCase();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const parseXml = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");

/** Accepts the workbook itself, or a zip holding the workbook plus images. */
async function openFile(file: File): Promise<{ book: JSZip; images: Images }> {
  const zip = await JSZip.loadAsync(file);
  const images: Images = new Map();
  if (zip.file("xl/workbook.xml")) return { book: zip, images };

  const files = Object.values(zip.files).filter(
    (f) => !f.dir && !f.name.startsWith("__MACOSX/") && !baseName(f.name).startsWith("~$"),
  );
  const books = files.filter((f) => /\.xlsx$/i.test(f.name));
  if (books.length !== 1) throw new Error("داخل فایل ZIP باید دقیقاً یک فایل اکسل (xlsx) باشد.");
  for (const f of files) if (IMAGE_RE.test(f.name)) images.set(baseName(f.name), f);
  return { book: await JSZip.loadAsync(await books[0].async("blob")), images };
}

export function ExcelImporter() {
  const qc = useQueryClient();
  const listCompanies = useServerFn(listAdminCompanies);
  const saveCompany = useServerFn(saveAdminCompany);
  const saveProduct = useServerFn(upsertExhibitionProduct);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [images, setImages] = useState<Images>(new Map());
  const [overwrite, setOverwrite] = useState(false);
  const [nextSort, setNextSort] = useState(0);
  const [progress, setProgress] = useState("");
  const [log, setLog] = useState<LogLine[]>([]);
  const push = (type: LogLine["type"], text: string) => setLog((l) => [...l, { type, text }]);

  async function check(file: File) {
    setBusy(true);
    setPlan(null);
    setLog([]);
    setFileName(file.name);
    try {
      const { book, images: found } = await openFile(file);
      const [sheets, companies, parks] = await Promise.all([
        readWorkbook(book, parseXml),
        listCompanies() as Promise<ExhibitionCompany[]>,
        fetchParks(),
      ]);
      const next = planImport(sheets, companies, parks);
      if (!next.companies.length && !next.products.length) throw new Error("هیچ ردیفی در فایل پر نشده است.");
      setNextSort(Math.max(0, ...companies.map((c) => c.sort_order ?? 0)) + 1);
      setImages(found);
      setPlan(next);
    } catch (e) {
      push("err", message(e));
    }
    setBusy(false);
  }

  /** Uploads a named image; a missing or refused one is a warning, not a failed row. */
  async function upload(companyId: string, name: string, label: string) {
    if (!name) return undefined;
    const entry = images.get(baseName(name));
    if (!entry) {
      push("warn", `${label}: تصویر «${name}» در فایل ZIP نبود`);
      return undefined;
    }
    try {
      return await uploadExhibitionAsset(companyId, new File([await entry.async("blob")], baseName(name)));
    } catch (e) {
      push("warn", `${label}: تصویر «${name}» بارگذاری نشد (${message(e)})`);
      return undefined;
    }
  }

  async function run() {
    if (!plan) return;
    setBusy(true);
    setLog([]);
    const companies = plan.companies.filter((c) => !c.errors.length);
    const products = plan.products.filter((p) => !p.errors.length);
    const total = companies.length + products.length;
    const failed = new Set<string>();
    const count = { created: 0, updated: 0, same: 0, products: 0, errors: 0 };
    let done = 0;
    let sort = nextSort;

    for (const c of companies) {
      setProgress(`${++done} از ${total}`);
      try {
        const wantsLogo = overwrite || !c.existing?.logo_url;
        const logoUrl = wantsLogo ? await upload(c.company_id, c.logoFile, c.name) : undefined;
        const data = companyPayload(c, { overwrite, logoUrl, sortOrder: sort });
        if (!data) {
          count.same++;
          continue;
        }
        await saveCompany({ data: data as any });
        if (c.existing) count.updated++;
        else {
          count.created++;
          sort++;
        }
        push("ok", `${c.name}: ${c.existing ? "به‌روزرسانی شد" : "اضافه شد"}`);
      } catch (e) {
        failed.add(c.company_id);
        count.errors++;
        push("err", `ردیف ${c.row}، ${c.name}: ${message(e)}`);
      }
    }

    const liveProducts = new Map<string, ExhibitionProduct[]>();
    for (const p of products) {
      setProgress(`${++done} از ${total}`);
      try {
        if (failed.has(p.company_id)) throw new Error("شرکت این محصول ذخیره نشد");
        let live = liveProducts.get(p.company_id);
        if (!live) {
          live = (await fetchExhibitionCompany(p.company_id)).products;
          liveProducts.set(p.company_id, live);
        }
        const match = live.find((x) => foldName(x.name) === foldName(p.name)) ?? null;
        const wantsImage = overwrite || !match?.image_url;
        const imageUrl = wantsImage ? await upload(p.company_id, p.imageFile, p.name) : undefined;
        const data = productPayload(p, match, { overwrite, imageUrl, sortOrder: live.length + p.row });
        if (!data) {
          count.same++;
          continue;
        }
        await saveProduct({ data: data as any });
        count.products++;
      } catch (e) {
        count.errors++;
        push("err", `محصول ردیف ${p.row}، ${p.name}: ${message(e)}`);
      }
    }

    push(
      count.errors ? "warn" : "ok",
      `پایان: ${count.created} شرکت جدید، ${count.updated} به‌روزرسانی، ${count.products} محصول، ${count.same} بدون تغییر، ${count.errors} خطا`,
    );
    for (const key of ["admin-exh-companies", "admin-exh-company", "admin-exh-products", "exh-public"])
      qc.invalidateQueries({ queryKey: [key] });
    setPlan(null);
    setProgress("");
    setBusy(false);
  }

  const problems = plan
    ? [
        ...plan.companies.filter((c) => c.errors.length).map((c) => ({ where: `شرکت‌ها، ردیف ${c.row}`, ...c })),
        ...plan.products.filter((p) => p.errors.length).map((p) => ({ where: `محصولات، ردیف ${p.row}`, ...p })),
      ]
    : [];
  const good = plan?.companies.filter((c) => !c.errors.length) ?? [];
  const updates = good.filter((c) => c.existing);
  const goodProducts = plan?.products.filter((p) => !p.errors.length) ?? [];
  const note = { fontSize: 13, color: "var(--ink-soft)", margin: "6px 0" } as const;

  return (
    <div className="panel" style={{ padding: 20, marginBottom: 16 }} data-testid="excel-importer">
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div>
          <h3 style={{ margin: 0 }}>ورود گروهی شرکت‌ها از اکسل</h3>
          <p style={note}>فایل اکسل، یا ZIP شامل اکسل و پوشه‌ی تصاویر. پیش از ثبت، نتیجه‌ی بررسی نمایش داده می‌شود.</p>
          <a href="/templates/companies-template.xlsx" download className="btn btn-ghost" style={{ fontSize: 12 }}>
            دانلود فایل الگو
          </a>
        </div>
        <div style={{ maxWidth: 240 }}>
          <FileUploadZone
            compact
            accept=".xlsx,.zip"
            label={busy ? "در حال پردازش…" : "انتخاب فایل اکسل یا ZIP"}
            fileName={fileName}
            onSelect={check}
            busy={busy}
          />
        </div>
      </div>

      {plan && (
        <div style={{ marginTop: 12 }}>
          <p style={{ margin: "6px 0", fontWeight: 700 }}>
            {good.length - updates.length} شرکت جدید، {updates.length} شرکت موجود، {goodProducts.length} محصول آماده‌ی ثبت
            {problems.length > 0 && `، ${problems.length} ردیف خطادار`}
          </p>
          {updates.length > 0 && (
            <>
              <p style={note}>از قبل در سایت هستند: {updates.map((c) => c.existing!.name).join("، ")}</p>
              <label style={{ display: "flex", gap: 8, fontSize: 13, alignItems: "center" }}>
                <input type="checkbox" checked={overwrite} disabled={busy} onChange={(e) => setOverwrite(e.target.checked)} />
                اطلاعات شرکت‌های موجود با اکسل جایگزین شود (در غیر این صورت فقط بخش‌های خالی پر می‌شود)
              </label>
            </>
          )}
          {plan.hasLoginData && (
            <p style={note}>شناسه ملی و موبایل مدیرعامل در این مرحله ذخیره نمی‌شود و حساب ورود نمی‌سازد.</p>
          )}
          {problems.length > 0 && (
            <ul style={{ fontSize: 13, color: "#ff7676", maxHeight: 200, overflowY: "auto", paddingInlineStart: 20 }}>
              {problems.map((p) => (
                <li key={p.where}>
                  {p.where}
                  {p.name && ` (${p.name})`}: {p.errors.join("؛ ")}
                </li>
              ))}
            </ul>
          )}
          <button
            className="btn btn-primary"
            style={{ marginTop: 8 }}
            disabled={busy || good.length + goodProducts.length === 0}
            onClick={run}
          >
            {busy ? `در حال ثبت… ${progress}` : problems.length ? "ثبت ردیف‌های بدون خطا" : "ثبت در سایت"}
          </button>
        </div>
      )}

      {log.length > 0 && (
        <div
          role="log"
          style={{ marginTop: 10, background: "var(--panel-2)", borderRadius: 8, padding: 10, maxHeight: 220, overflowY: "auto", fontSize: 12 }}
        >
          {log.map((l, i) => (
            <div key={i} style={{ color: l.type === "err" ? "#ff7676" : l.type === "warn" ? "#e3b341" : "var(--ink-soft)" }}>
              {l.type === "ok" ? "✓ " : l.type === "warn" ? "⚠ " : "✗ "}
              {l.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
