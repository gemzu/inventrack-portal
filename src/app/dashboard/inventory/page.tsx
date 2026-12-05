"use client";
import { itemIdentity } from "@/lib/itemIdentity";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import RollNumber from "@/components/inventory/RollNumber";
import AdminGuard from "@/components/AdminGuard";
import PageShell from "@/components/page-shell";
import { supabase } from "@/lib/supabase";
import { fetchAll } from "@/lib/fetchAll";
import { useAuth } from "@/context/AuthContext";
import { Download, Package, Boxes, ChevronRight, Upload, Loader2, X, FileSpreadsheet, Save, Trash2, ScanText, Lock } from "lucide-react";
import dynamic from "next/dynamic";
/* Loaded when an item's panel opens, not with the table: it brings the animation library with it. */
const LabelReader = dynamic(() => import("@/components/inventory/LabelReader"), { ssr: false });
import { REVIEW_LABEL, ReviewKind, readItemPhoto, reviewKinds } from "@/lib/labelRead";
import EmptyState from "@/components/EmptyState";
import PhotoViewer from "@/components/PhotoViewer";
import { useToast } from "@/components/Toast";
import Status from "@/components/Status";
import { SalesOrderButton } from "@/components/sales/CreateSalesOrder";
import { BulkPriceButton } from "@/components/sales/BulkPrice";
import { Panel, Figure, Rule, ColHead, CrateSkeleton } from "@/components/console/surfaces";
import { thumbUrl, onThumbError } from "@/lib/thumbs";
import { printLabels } from "@/lib/printLabels";
import StockHistory from "@/components/inventory/StockHistory";
import {
  Action, Chip, Drawer, Field, Input, Modal, SearchInput, Segmented, Select,
} from "@/components/console/controls";

interface Item {
  id: string;
  modelId: string;
  barcode: string;
  displayName?: string;
  brand?: string;
  partNumber?: string;
  manufacturer?: string;
  description?: string;
  quantity: number;
  status: string;
  facilityId?: string;
  boxId?: string;
  costPrice?: number;
  sellingPrice?: number;
  reorderPoint?: number | null;
  expiryDate?: string | null;
  lotNumber?: string | null;
  serialNumber?: string | null;
  imageUrl?: string;
  imageUrls?: string[];
  /* What each photo shows, by link: item, upc (barcode) or label. */
  photoTypes?: Record<string, string>;
  /* Everything printed on the label, read from a photo of it. */
  labelText?: string | null;
  /* Where the barcode came from: scanned, typed or photo. No source (every
     line from before label reading) counts as scanned: locked. */
  barcodeSource?: string | null;
  /* Set by the label reader: what it flagged, when it read, the last apply. */
  ocrFlags?: string[];
  ocrReadAt?: string | null;
  ocrLastApply?: { at?: string; after?: Record<string, unknown> } | null;
  createdAt: unknown;
  updatedAt: unknown;
}

function mapItem(row: Record<string, unknown>): Item {
  return {
    id: row.id as string,
    modelId: row.model_id as string,
    barcode: row.barcode as string,
    displayName: row.display_name as string | undefined,
    brand: row.brand as string | undefined,
    partNumber: row.part_number as string | undefined,
    manufacturer: row.manufacturer as string | undefined,
    description: row.description as string | undefined,
    quantity: row.quantity as number,
    status: row.status as string,
    facilityId: row.facility_id as string | undefined,
    boxId: row.box_id as string | undefined,
    costPrice: row.cost_price as number | undefined,
    sellingPrice: row.selling_price as number | undefined,
    reorderPoint: (row.reorder_point ?? null) as number | null,
    expiryDate: (row.expiry_date ?? null) as string | null,
    lotNumber: (row.lot_number ?? null) as string | null,
    serialNumber: (row.serial_number ?? null) as string | null,
    imageUrl: row.image_url as string | undefined,
    /* A line can have a cover and an empty list (109 did, 2026-10-18); the
       panel reads the list, so the cover counts as its first photo. */
    imageUrls: Array.isArray(row.image_urls) && row.image_urls.length
      ? (row.image_urls as string[])
      : row.image_url ? [row.image_url as string] : [],
    photoTypes: (row.photo_types && typeof row.photo_types === "object" ? row.photo_types : {}) as Record<string, string>,
    labelText: (row.label_text ?? null) as string | null,
    barcodeSource: (row.barcode_source ?? null) as string | null,
    ocrFlags: Array.isArray(row.ocr_flags) ? (row.ocr_flags as string[]) : [],
    ocrReadAt: (row.ocr_read_at ?? null) as string | null,
    ocrLastApply: (row.ocr_last_apply ?? null) as Item["ocrLastApply"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* Everything the list needs. Not ocr_suggestion: the label reader keeps the
   whole label and word positions there, loaded when an item is opened. */
const ITEM_COLUMNS: string =
  "id,org_id,model_id,barcode,display_name,brand,part_number,manufacturer,description,quantity,status,facility_id,box_id," +
  "cost_price,selling_price,reorder_point,expiry_date,lot_number,serial_number,image_url,image_urls,photo_types,label_text," +
  "barcode_source,ocr_flags,ocr_read_at,ocr_last_apply,created_at,updated_at";

export default function InventoryPage() {
  const { orgId, facilities, user, userPermissions, orgData, canSales } = useAuth();
  const { toast } = useToast();
  const [myCanDelete, setMyCanDelete] = useState(false);
  const [view, setView] = useState<"items" | "boxes">("items");
  const [items, setItems] = useState<Item[]>([]);
  /* What moved since this person last looked: scans in the app change counts all day while this table
     sits open, and nothing said which lines. { [id]: { from: number | null (null = new line), to } },
     plus when that last look was. Kept in this browser only, per company and person; read-only, it
     changes nothing in the data. */
  const [moved, setMoved] = useState<Record<string, { from: number | null; to: number }>>({});
  const [movedSince, setMovedSince] = useState<string | null>(null);
  /* The changed lines can be anywhere in a long list: this narrows the table to them. */
  const [onlyMoved, setOnlyMoved] = useState(false);
  const itemsRef = useRef<Item[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const [boxes, setBoxes] = useState<Array<Record<string, unknown>>>([]);
  const [filtered, setFiltered] = useState<Item[]>([]);
  /* ?q= (the Ctrl+K search) arrives already searched; ?item=<id> also opens that item. */
  const [search, setSearch] = useState("");
  useEffect(() => {
    // Read after the page is up: during an in-app jump the address has not changed yet when the page first draws.
    const q = new URLSearchParams(window.location.search).get("q");
    if (q) setSearch(q);
  }, []);
  /* What the list filters by. The box shows each letter at once; the list (every line, 600+ on a real
     account) follows a moment behind instead of being redrawn before the next letter can appear. */
  const listSearch = useDeferredValue(search);
  const [histResults, setHistResults] = useState<Array<Record<string, unknown>>>([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [facilityFilter, setFacilityFilter] = useState("all");
  const [reviewFilter, setReviewFilter] = useState<"all" | ReviewKind>("all");
  const [bulkRead, setBulkRead] = useState<{ done: number; total: number; stopped?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [editItem, setEditItem] = useState<Item | null>(null);
  const [viewer, setViewer] = useState<{ photos: string[]; start: number } | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importData, setImportData] = useState<{ modelId: string; quantity: number }[]>([]);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ added: number; updated: number; errors: number } | null>(null);
  const [editQty, setEditQty] = useState(0);
  const [uploadingImg, setUploadingImg] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBoxId, setBulkBoxId] = useState("");

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const clearSelection = () => setSelected(new Set());

  /* Labels for the selected items, many to a page. The tab opens first (a pop-up must start from the click). */
  const bulkLabels = async () => {
    if (selected.size === 0) return;
    const tab = window.open("", "_blank");
    try {
      await printLabels(items.filter((i) => selected.has(i.id)), tab);
    } catch (e) {
      tab?.close();
      toast(e instanceof Error ? e.message : "Could not make the labels", "error");
    }
  };

  const bulkDelete = async () => {
    if (selected.size === 0) return;
    if (!canDelete) { toast("You don't have delete access. Ask your organization owner.", "error"); return; }
    if (!confirm(`Delete ${selected.size} item(s)? This cannot be undone.`)) return;
    const ids = Array.from(selected);
    try {
      const { error } = await supabase.from("inventory").delete().in("id", ids);
      if (error) throw error;
      setItems((prev) => prev.filter((i) => !selected.has(i.id)));
      clearSelection();
      toast(`Deleted ${ids.length} item(s)`, "success");
    } catch { toast("Could not delete items", "error"); }
  };

  const bulkMoveToBox = async (boxId: string | null) => {
    if (selected.size === 0) return;
    const ids = Array.from(selected);
    try {
      const { error } = await supabase.from("inventory").update({ box_id: boxId }).in("id", ids);
      if (error) throw error;
      setItems((prev) => prev.map((i) => (selected.has(i.id) ? { ...i, boxId: boxId || undefined } : i)));
      clearSelection();
      setBulkBoxId("");
      toast(boxId ? `Moved ${ids.length} to box` : `Removed ${ids.length} from box`, "success");
    } catch { toast("Could not move items", "error"); }
  };

  const bulkStatus = async (status: string) => {
    if (selected.size === 0) return;
    const ids = Array.from(selected);
    try {
      const { error } = await supabase.from("inventory").update({ status }).in("id", ids);
      if (error) throw error;
      setItems((prev) => prev.map((i) => (selected.has(i.id) ? { ...i, status } : i)));
      clearSelection();
      toast(`Set ${ids.length} to ${status}`, "success");
    } catch { toast("Could not update items", "error"); }
  };

  // Delete-access gating (mirrors the mobile app). Free only for our org; every
  // other org keeps unrestricted delete. Org creator/owner/superadmin always
  // can; other members need the owner-granted can_delete flag.
  const DELETE_ACCESS_ORGS = ["054fd1ca-927b-413f-93a4-c1e4d1f3853a"];
  const isOrgCreator = !!(orgData?.ownerId && user?.id && orgData.ownerId === user.id);
  const isOwner = isOrgCreator || userPermissions === "owner";
  const isSuperAdmin = isOwner || userPermissions === "superadmin";
  const deleteAccessEnabled = orgId ? DELETE_ACCESS_ORGS.includes(orgId) : false;
  const canDelete = deleteAccessEnabled ? (isSuperAdmin || myCanDelete) : true;

  // Load this user's own delete grant so granted staff can delete too.
  useEffect(() => {
    if (!orgId || !user?.id || !deleteAccessEnabled) return;
    supabase
      .from("organization_memberships")
      .select("can_delete")
      .eq("org_id", orgId)
      .eq("user_id", user.id)
      .maybeSingle()
      .then(({ data }) => setMyCanDelete(data?.can_delete === true));
  }, [orgId, user?.id, deleteAccessEnabled]);

  const deleteItem = async () => {
    if (!editItem) return;
    if (!canDelete) {
      toast("You don't have delete access. Ask your organization owner.", "error");
      return;
    }
    if (!confirm(`Delete "${editItem.displayName || editItem.modelId}"? This cannot be undone.`)) return;
    try {
      const { error } = await supabase.from("inventory").delete().eq("id", editItem.id);
      if (error) throw error;
      setItems((prev) => prev.filter((i) => i.id !== editItem.id));
      toast("Item deleted", "success");
      closePanel();
    } catch {
      toast("Could not delete item", "error");
    }
  };

  const handleCsvFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = ev.target?.result as string;
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2) return;
      const header = lines[0].split(",").map((h) => h.trim().replace(/"/g, ""));
      const modelIdx = header.findIndex((h) => h.toLowerCase().includes("model") || h.toLowerCase() === "barcode");
      const qtyIdx = header.findIndex((h) => h.toLowerCase().includes("qty") || h.toLowerCase() === "quantity");
      if (modelIdx === -1) { alert("CSV must have a 'Model ID' or 'Barcode' column"); return; }
      const parsed = lines.slice(1).map((line) => {
        const cols = line.split(",").map((c) => c.trim().replace(/"/g, ""));
        return {
          modelId: cols[modelIdx] || "",
          quantity: qtyIdx >= 0 ? parseInt(cols[qtyIdx] || "0", 10) || 0 : 0,
        };
      }).filter((r) => r.modelId);
      setImportData(parsed);
    };
    reader.readAsText(file);
  };

  const runImport = async () => {
    if (!orgId || importData.length === 0) return;
    setImporting(true);
    const result = { added: 0, updated: 0, errors: 0 };
    const existingMap = new Map<string, string>();
    items.forEach((i) => { if (i.barcode) existingMap.set(i.barcode, i.id); if (i.modelId) existingMap.set(i.modelId, i.id); });

    for (const item of importData) {
      const existingId = existingMap.get(item.modelId);
      if (existingId) {
        const { error } = await supabase.from("inventory").update({ quantity: item.quantity }).eq("id", existingId);
        if (error) { result.errors++; } else { result.updated++; }
      } else {
        const { data: newRow, error } = await supabase.from("inventory").insert({
          model_id: item.modelId, barcode: item.modelId, quantity: item.quantity,
          status: "available", reserved_by: null, reserved_at: null, reservation_expiry: null,
          org_id: orgId,
        }).select("id").single();
        /* Already in stock but not in the list loaded on this page (the
           barcode is unique per company): set that line instead of
           counting a failure. */
        if (error && (error as { code?: string }).code === "23505") {
          const { data: same } = await supabase.from("inventory").select("id").eq("org_id", orgId).eq("barcode", item.modelId).limit(1);
          const id = same?.[0]?.id as string | undefined;
          const upd = id ? await supabase.from("inventory").update({ quantity: item.quantity }).eq("id", id).select("id") : null;
          if (id && upd && !upd.error && upd.data?.length) { result.updated++; existingMap.set(item.modelId, id); }
          else result.errors++;
        } else if (error) { result.errors++; } else {
          result.added++;
          if (newRow) existingMap.set(item.modelId, newRow.id);
          // Remember in the permanent UPC catalog (fire-and-forget).
          supabase.rpc("catalog_remember", { p_org_id: orgId, p_barcode: item.modelId, p_model_id: item.modelId }).then(() => {}, () => {});
        }
      }
    }

    setImportResult(result);
    setImporting(false);
    toast(
      `Import complete: ${result.added} added, ${result.updated} updated${result.errors ? `, ${result.errors} could not be saved` : ""}`,
      result.errors ? "error" : "success"
    );
    // Reload inventory
    const data = await fetchAll(() => supabase.from("inventory").select(ITEM_COLUMNS).eq("org_id", orgId).order("id"));
    const mapped = (data as unknown as Array<Record<string, unknown>>).map(mapItem);
    setItems(mapped);
    setFiltered(mapped);
  };

  /* The counts this person last saw, kept in this browser (per company and person). */
  const seenKey = orgId && user?.id ? `inv_seen_v1:${orgId}:${user.id}` : null;
  const readSeen = (): { at: string; q: Record<string, number> } | null => {
    if (!seenKey) return null;
    try { return JSON.parse(localStorage.getItem(seenKey) || "null"); } catch { return null; }
  };
  /* Compare a fresh list with what was seen, show what moved, then remember the fresh list as seen. */
  const noteMoves = (fresh: Item[], seen: { at: string; q: Record<string, number> } | null) => {
    if (seen && seen.q) {
      const next: Record<string, { from: number | null; to: number }> = {};
      for (const i of fresh) {
        const was = seen.q[i.id];
        if (was === undefined) next[i.id] = { from: null, to: i.quantity || 0 };
        else if (was !== (i.quantity || 0)) next[i.id] = { from: was, to: i.quantity || 0 };
      }
      if (Object.keys(next).length) {
        setMoved((prev) => ({ ...prev, ...next }));
        setMovedSince((s) => s || seen.at);
      }
    }
    if (!seenKey) return;
    try {
      const q: Record<string, number> = {};
      for (const i of fresh) q[i.id] = i.quantity || 0;
      localStorage.setItem(seenKey, JSON.stringify({ at: new Date().toISOString(), q }));
    } catch { /* storage full or blocked: the table still works, it just cannot say what moved */ }
  };

  /* Back on this tab after a while: fetch the list again, so counts scanned in the app meanwhile show
     here (and are marked) without a reload. At most every 30 s. */
  const lastFetch = useRef(0);
  useEffect(() => {
    if (!orgId) return;
    const onShow = async () => {
      if (document.visibilityState !== "visible" || Date.now() - lastFetch.current < 30000) return;
      lastFetch.current = Date.now();
      try {
        const data = await fetchAll(() => supabase.from("inventory").select(ITEM_COLUMNS).eq("org_id", orgId).order("id"));
        const fresh = (data as unknown as Array<Record<string, unknown>>).map(mapItem);
        const q: Record<string, number> = {};
        for (const i of itemsRef.current) q[i.id] = i.quantity || 0;
        noteMoves(fresh, { at: new Date(lastFetch.current - 1).toISOString(), q });
        setItems(fresh);
      } catch { /* keep what is on screen */ }
    };
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => { document.removeEventListener("visibilitychange", onShow); window.removeEventListener("focus", onShow); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId, seenKey]);

  useEffect(() => {
    if (!orgId) { setLoading(false); return; }
    lastFetch.current = Date.now();
    const load = async () => {
      const [data, { data: bData }] = await Promise.all([
        fetchAll(() => supabase.from("inventory").select(ITEM_COLUMNS).eq("org_id", orgId).order("id")),
        supabase.from("boxes").select("*").eq("org_id", orgId),
      ]);
      const mapped = (data as unknown as Array<Record<string, unknown>>).map(mapItem);
      noteMoves(mapped, readSeen());
      setItems(mapped);
      setFiltered(mapped);
      setBoxes((bData as Array<Record<string, unknown>>) || []);
      setLoading(false);
      const want = new URLSearchParams(window.location.search).get("item");
      const found = want ? mapped.find((i) => i.id === want) : null;
      if (found) { setEditItem(found); setEditQty(found.quantity); }
    };
    load();
    // noteMoves/readSeen read the person's key, which is known whenever orgId is: loading once per company is right.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId]);

  useEffect(() => {
    let result = items;
    const search = listSearch;
    if (search) {
      /* Every word typed, anywhere in the item - its label text and part
         number too - and spaces or dashes do not matter: "0612 BEETL"
         finds 0612BEETL. */
      const squash = (v: string) => v.replace(/[\s\-_./]/g, "");
      const words = search.toLowerCase().split(/\s+/).filter(Boolean);
      const whole = squash(search.toLowerCase());
      result = result.filter((i) => {
        const hay = [i.modelId, i.barcode, i.displayName, i.brand, i.partNumber, i.labelText]
          .filter(Boolean).join(" ").toLowerCase();
        const flat = squash(hay);
        return flat.includes(whole) || words.every((w) => hay.includes(w) || flat.includes(squash(w)));
      });
    }
    if (statusFilter !== "all") result = result.filter((i) => i.status === statusFilter);
    if (facilityFilter !== "all") result = result.filter((i) => i.facilityId === facilityFilter);
    if (reviewFilter !== "all") result = result.filter((i) => reviewKinds(i).includes(reviewFilter));
    if (onlyMoved) result = result.filter((i) => moved[i.id]);
    setFiltered(result);
  }, [listSearch, statusFilter, facilityFilter, reviewFilter, items, onlyMoved, moved]);

  /* How many lines need a look, by reason (the chips under the filters). */
  const reviewCounts = useMemo(() => {
    const c: Record<ReviewKind, number> = { no_barcode: 0, unread: 0, mismatch: 0, ambiguous: 0, unreadable: 0 };
    for (const i of items) for (const k of reviewKinds(i)) c[k]++;
    return c;
  }, [items]);

  /* Read every photo that has not been read, two at a time. Stops when the
     account's reading limit for the hour or day is reached. */
  const readAllUnread = async () => {
    const todo = items.filter((i) => (i.imageUrls?.length || 0) > 0 && !i.ocrReadAt);
    if (!todo.length) { toast("Every photo has been read.", "success"); return; }
    if (!confirm(`Read the photos of ${todo.length} item(s)? Nothing on the items changes; the results wait for you to apply.`)) return;
    let done = 0; let stopped: string | undefined; let next = 0;
    setBulkRead({ done: 0, total: todo.length });
    const worker = async () => {
      while (next < todo.length && !stopped) {
        const it = todo[next++];
        const r = await readItemPhoto(it.id);
        done++;
        if (!r.ok) { if (r.limited) stopped = r.message; }
        else if (r.skipped === undefined) setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, ocrReadAt: r.suggestion.read_at, ocrFlags: r.flags } : x)));
        setBulkRead({ done, total: todo.length, stopped });
      }
    };
    await Promise.all([worker(), worker()]);
    toast(stopped ? `Stopped after ${done}: ${stopped}` : `Read ${done} item(s)`, stopped ? "error" : "success");
    setTimeout(() => setBulkRead(null), 4000);
  };

  // "From history": products previously entered under this search term whose
  // UPC is no longer in current inventory. Debounced query on product_catalog.
  useEffect(() => {
    const q = search.trim();
    if (!orgId || q.length < 2) { setHistResults([]); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      const like = `%${q.replace(/[%_]/g, "")}%`;
      const { data } = await supabase
        .from("product_catalog")
        .select("*")
        .eq("org_id", orgId)
        .or(
          `barcode.ilike.${like},brand.ilike.${like},part_number.ilike.${like},model_id.ilike.${like},display_name.ilike.${like}`
        )
        .order("last_seen_at", { ascending: false })
        .limit(30);
      if (cancelled) return;
      const live = new Set(items.map((i) => (i.barcode || "").trim()).filter(Boolean));
      setHistResults(
        ((data as Array<Record<string, unknown>>) || []).filter(
          (h) => h.barcode && !live.has(String(h.barcode).trim())
        )
      );
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [search, orgId, items]);

  const boxCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const it of items) {
      const key = it.boxId || "loose";
      m[key] = (m[key] || 0) + 1;
    }
    return m;
  }, [items]);

  const exportCsv = () => {
    const header = "Model ID,Barcode,Name,Brand,Status,Quantity,Cost,Price,Facility,Box,Box ID\n";
    const rows = filtered.map((i) => {
      const fac = (facilities || []).find((f) => f.id === i.facilityId)?.name || "";
      const boxCode = i.boxId ? (String(boxes.find((b) => b.id === i.boxId)?.code || "")) : "Loose";
      const boxId = i.boxId || "";
      return `"${i.modelId}","${i.barcode}","${i.displayName || ""}","${i.brand || ""}","${i.status}",${i.quantity},${i.costPrice || ""},${i.sellingPrice || ""},"${fac}","${boxCode}","${boxId}"`;
    }).join("\n");
    const blob = new Blob([header + rows], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "inventory.csv";
    a.click();
  };

  const updateStatus = async (item: Item, newStatus: string) => {
    try {
      const { error } = await supabase.from("inventory").update({ status: newStatus }).eq("id", item.id);
      if (error) throw error;
      setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: newStatus } : i)));
      setEditItem((prev) => prev ? { ...prev, status: newStatus } : null);
      toast(`Status updated to ${newStatus}`, "success");
    } catch {
      toast("Failed to update status", "error");
    }
  };

  const saveQuantity = async () => {
    if (!editItem) return;
    try {
      const { error } = await supabase.from("inventory").update({ quantity: editQty }).eq("id", editItem.id);
      if (error) throw error;
      setItems((prev) => prev.map((i) => (i.id === editItem.id ? { ...i, quantity: editQty } : i)));
      setEditItem((prev) => prev ? { ...prev, quantity: editQty } : null);
      toast("Quantity updated", "success");
    } catch {
      toast("Failed to update quantity", "error");
    }
  };

  // Reflect a partial item change into both the list and the open panel.
  const applyItemChange = (patch: Partial<Item>) => {
    if (!editItem) return;
    setItems((prev) => prev.map((i) => (i.id === editItem.id ? { ...i, ...patch } : i)));
    setEditItem((prev) => (prev ? { ...prev, ...patch } : null));
  };

  const saveField = async (field: "display_name" | "brand" | "part_number", value: string) => {
    if (!editItem) return;
    const key = field === "display_name" ? "displayName" : field === "part_number" ? "partNumber" : "brand";
    const current = (editItem as unknown as Record<string, unknown>)[key];
    if ((current || "") === value) return; // no change
    try {
      const { error } = await supabase.from("inventory").update({ [field]: value || null }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ [key]: value || undefined } as Partial<Item>);
      // Keep the permanent UPC catalog current with the edited details.
      const bc = (editItem.barcode || editItem.modelId || "").trim();
      if (orgId && bc) {
        const next = { ...(editItem as unknown as Record<string, string>), [key]: value };
        supabase.rpc("catalog_remember", {
          p_org_id: orgId, p_barcode: bc,
          p_model_id: next.modelId || null, p_part_number: next.partNumber || null,
          p_brand: next.brand || null, p_display_name: next.displayName || null,
        }).then(() => {}, () => {});
      }
    } catch { toast("Failed to save", "error"); }
  };

  const saveReorderPoint = async (raw: string) => {
    if (!editItem) return;
    const val = raw.trim() === "" ? null : Math.max(0, parseInt(raw, 10) || 0);
    if ((editItem.reorderPoint ?? null) === val) return;
    try {
      const { error } = await supabase.from("inventory").update({ reorder_point: val }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ reorderPoint: val });
    } catch { toast("Failed to save reorder point", "error"); }
  };

  const saveTracking = async (
    field: "expiry_date" | "lot_number" | "serial_number",
    key: "expiryDate" | "lotNumber" | "serialNumber",
    value: string
  ) => {
    if (!editItem) return;
    const val = value.trim() === "" ? null : value.trim();
    if ((editItem[key] ?? null) === val) return;
    try {
      const { error } = await supabase.from("inventory").update({ [field]: val }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ [key]: val } as Partial<Item>);
    } catch { toast("Failed to save", "error"); }
  };

  /* Blank clears the price; anything else must be a plain amount. */
  const savePrice = async (
    field: "cost_price" | "selling_price",
    key: "costPrice" | "sellingPrice",
    input: HTMLInputElement
  ) => {
    if (!editItem) return;
    const raw = input.value.replace(/[$,\s]/g, "");
    const now = editItem[key] ?? null;
    const shown = now != null ? Number(now).toFixed(2) : "";
    if (raw !== "" && !/^\d+(\.\d{0,2})?$/.test(raw)) {
      toast("Type a price like 12.50", "error");
      input.value = shown;
      return;
    }
    const val = raw === "" ? null : Math.round(Number(raw) * 100) / 100;
    input.value = val != null ? val.toFixed(2) : "";
    if ((now == null ? null : Number(now)) === val) return;
    try {
      const { error } = await supabase.from("inventory").update({ [field]: val }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ [key]: val ?? undefined } as Partial<Item>);
      toast(field === "cost_price" ? "Cost saved" : "Sale price saved", "success");
    } catch {
      input.value = shown;
      toast("Price not saved", "error");
    }
  };

  const moveToFacility = async (facilityId: string | null) => {
    if (!editItem) return;
    try {
      const { error } = await supabase.from("inventory").update({ facility_id: facilityId }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ facilityId: facilityId || undefined });
      toast("Facility updated", "success");
    } catch { toast("Failed to move facility", "error"); }
  };

  const moveToBox = async (boxId: string | null) => {
    if (!editItem) return;
    try {
      const { error } = await supabase.from("inventory").update({ box_id: boxId }).eq("id", editItem.id);
      if (error) throw error;
      applyItemChange({ boxId: boxId || undefined });
      toast(boxId ? "Moved to box" : "Removed from box", "success");
    } catch { toast("Failed to move box", "error"); }
  };

  const handleUploadImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !editItem) return;
    setUploadingImg(true);
    try {
      const key = editItem.barcode || editItem.modelId || editItem.id;
      const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
      /* Photos are served from public links, so the name has to be
         unguessable - the upload time alone could be found by trying times. */
      const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
      const tail = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => alphabet[b % 32]).join("");
      const path = `items/${key}/${Date.now()}_${tail}.${ext}`;
      let bucketUsed = "product-images";
      let upErr = (await supabase.storage.from("product-images").upload(path, file, { contentType: file.type, upsert: true })).error;
      if (upErr) {
        bucketUsed = "chat-images";
        upErr = (await supabase.storage.from("chat-images").upload(path, file, { contentType: file.type, upsert: true })).error;
      }
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from(bucketUsed).getPublicUrl(path);
      const url = pub.publicUrl;
      const nextUrls = [...(editItem.imageUrls || []), url];
      const { error } = await supabase.from("inventory").update({ image_urls: nextUrls, image_url: nextUrls[0] }).eq("id", editItem.id);
      if (error) {
        // image_urls column may not exist yet - at least set the cover.
        await supabase.from("inventory").update({ image_url: nextUrls[0] }).eq("id", editItem.id);
      }
      applyItemChange({ imageUrls: nextUrls, imageUrl: nextUrls[0] });
      toast("Photo added", "success");
    } catch { toast("Upload failed", "error"); }
    finally { setUploadingImg(false); }
  };

  const removeImage = async (url: string) => {
    if (!editItem) return;
    const nextUrls = (editItem.imageUrls || []).filter((u) => u !== url);
    try {
      const { error } = await supabase.from("inventory").update({ image_urls: nextUrls, image_url: nextUrls[0] || null }).eq("id", editItem.id);
      if (error) await supabase.from("inventory").update({ image_url: nextUrls[0] || null }).eq("id", editItem.id);
      applyItemChange({ imageUrls: nextUrls, imageUrl: nextUrls[0] || undefined });
    } catch { toast("Failed to remove photo", "error"); }
  };

  const openPanel = (item: Item) => {
    setEditItem(item);
    setEditQty(item.quantity);
  };

  const closePanel = () => {
    setEditItem(null);
  };

  /* Waiting looks like empty racks, not a spinner in the middle of nothing. */
  if (loading) {
    return (
      <AdminGuard area="stock">
        <PageShell title="Inventory" subtitle="Reading the floor.">
          <div className="space-y-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <CrateSkeleton key={i} className="h-14 w-full" delay={i * 0.06} />
            ))}
          </div>
        </PageShell>
      </AdminGuard>
    );
  }

  const facilityName = (id?: string) => (facilities || []).find((f) => f.id === id)?.name;
  const boxCode = (id?: string) => (id ? String(boxes.find((b) => b.id === id)?.code || "") : "");

  const shown = filtered.length;
  const units = filtered.reduce((n, i) => n + (i.quantity || 0), 0);
  const allSelected = selected.size === shown && shown > 0;

  return (
    <AdminGuard area="stock">
      <PageShell
        title="Inventory"
        subtitle="Every unit on the floor. Open a line to change it; edits save as you leave each field."
        actions={
          <>
            <Action onClick={exportCsv}>
              <Download className="h-3.5 w-3.5" /> Export
            </Action>
            <Action onClick={readAllUnread} disabled={!!bulkRead && !bulkRead.stopped && bulkRead.done < bulkRead.total}>
              <ScanText className="h-3.5 w-3.5" />
              {bulkRead ? `Reading ${bulkRead.done}/${bulkRead.total}` : "Read photos"}
            </Action>
            <Action solid onClick={() => setShowImport(true)}>
              <Upload className="h-3.5 w-3.5" /> Import CSV
            </Action>
          </>
        }
      >
        <div className="space-y-8">
          {/* What the filters currently add up to. The count is the headline of
              this screen, so it is set like one rather than hidden in a caption. */}
          <div className="reveal flex flex-wrap items-baseline gap-x-10 gap-y-4">
            {/* The totals count to their new value after a search or filter, so the change reads as a change. */}
            <Figure label="Lines shown" value={<RollNumber value={shown} />} />
            <Figure label="Units" value={<RollNumber value={units} />} />
            {Object.keys(moved).length > 0 && (
              <Figure
                label="Changed"
                value={<RollNumber value={Object.keys(moved).length} from={0} />}
                note={movedSince ? `since ${new Date(movedSince).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : undefined}
                tone="brand"
              />
            )}
            {Object.keys(moved).length > 0 && (
              <Chip on={onlyMoved} onClick={() => setOnlyMoved((v) => !v)}>
                {onlyMoved ? "Show every line" : "Show only these"}
              </Chip>
            )}
            {selected.size > 0 && (
              <Figure label="Selected" value={selected.size} tone="brand" />
            )}
          </div>

          <Segmented
            value={view}
            onChange={setView}
            options={[
              { value: "items", label: "Items" },
              { value: "boxes", label: "Boxes" },
            ]}
          />

          {/* ── Filters ─────────────────────────────────────────── */}
          <div className="space-y-4">
            <SearchInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onClear={() => setSearch("")}
              placeholder="Model, barcode, or name"
              aria-label="Search inventory"
            />
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-[12px] text-muted-foreground">
                Status
              </span>
              {["all", "available", "reserved", "sold"].map((s) => (
                <Chip key={s} on={statusFilter === s} onClick={() => setStatusFilter(s)}>
                  {s === "all" ? "Any" : s}
                </Chip>
              ))}

              {(facilities || []).length > 0 && (
                <>
                  <span className="ml-4 mr-1 text-[12px] text-muted-foreground">
                    Site
                  </span>
                  <Chip on={facilityFilter === "all"} onClick={() => setFacilityFilter("all")}>
                    Any
                  </Chip>
                  {(facilities || []).map((f) => (
                    <Chip
                      key={f.id}
                      on={facilityFilter === f.id}
                      onClick={() => setFacilityFilter(f.id)}
                    >
                      {f.name}
                    </Chip>
                  ))}
                </>
              )}
            </div>
            {(reviewCounts.no_barcode + reviewCounts.unread + reviewCounts.mismatch + reviewCounts.ambiguous + reviewCounts.unreadable) > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-1 text-[12px] text-muted-foreground">Needs a look</span>
                <Chip on={reviewFilter === "all"} onClick={() => setReviewFilter("all")}>All</Chip>
                {(Object.keys(REVIEW_LABEL) as ReviewKind[]).filter((k) => reviewCounts[k] > 0).map((k) => (
                  <Chip key={k} on={reviewFilter === k} onClick={() => setReviewFilter(reviewFilter === k ? "all" : k)}>
                    {REVIEW_LABEL[k]} · {reviewCounts[k]}
                  </Chip>
                ))}
              </div>
            )}
          </div>

          {/* ── Bulk bar ────────────────────────────────────────── */}
          {view === "items" && selected.size > 0 && (
            <div className="panel panel-live sticky top-16 z-20 flex flex-wrap items-center gap-3 bg-background/90 px-4 py-3 backdrop-blur-xl">
              <span className="text-[12px] text-[var(--brand-2)]">
                {selected.size} selected
              </span>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {["available", "reserved", "sold"].map((s) => (
                  <Chip key={s} onClick={() => bulkStatus(s)}>
                    Mark {s}
                  </Chip>
                ))}
                <Select
                  value={bulkBoxId}
                  aria-label="Move selection to a box"
                  className="w-auto py-1.5 text-xs"
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "__loose__") bulkMoveToBox(null);
                    else if (v) bulkMoveToBox(v);
                  }}
                >
                  <option value="">Move to box…</option>
                  <option value="__loose__">Loose (remove from box)</option>
                  {boxes.map((b) => (
                    <option key={String(b.id)} value={String(b.id)}>
                      {String(b.code || "Box")}
                    </option>
                  ))}
                </Select>
                <Chip onClick={bulkLabels}>Print labels</Chip>
                <button
                  onClick={bulkDelete}
                  className="rounded-md border border-destructive/40 px-3 py-1.5 text-[12px] text-destructive transition-colors duration-300 hover:bg-destructive/10"
                >
                  Delete
                </button>
                <BulkPriceButton
                  items={items.filter((i) => selected.has(i.id)).map((i) => ({
                    id: i.id, name: i.displayName || i.modelId || i.barcode || "Item", status: i.status, sellingPrice: i.sellingPrice,
                  }))}
                  onSaved={(prices) => setItems((prev) => prev.map((i) => (i.id in prices ? { ...i, sellingPrice: prices[i.id] } : i)))}
                />
                {canSales && (
                  <SalesOrderButton items={items.filter((i) => selected.has(i.id))} />
                )}
                <button
                  onClick={clearSelection}
                  className="px-2 py-1.5 text-[12px] text-muted-foreground transition-colors duration-300 hover:text-foreground"
                >
                  Clear
                </button>
              </div>
            </div>
          )}

          {view === "items" ? (
            <Panel className="reveal">
              {/* Column heads. Mono and quiet — the data is the loud part. */}
              <div className="hidden items-center gap-4 border-b border-border px-5 py-2.5 md:flex">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(filtered.map((i) => i.id)) : new Set())
                  }
                  aria-label="Select every shown line"
                  className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--brand-2)]"
                />
                <ColHead className="min-w-0 flex-1">Item</ColHead>
                <ColHead className="w-28 shrink-0">Status</ColHead>
                <ColHead className="w-14 shrink-0 text-right">Qty</ColHead>
                <ColHead className="w-40 shrink-0">Location</ColHead>
                <span className="w-4 shrink-0" />
              </div>

              {filtered.map((item) => {
                const id = itemIdentity(item);
                const picked = selected.has(item.id);
                return (
                  <div
                    key={item.id}
                    onClick={() => openPanel(item)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openPanel(item);
                      }
                    }}
                    className={`row-line group flex cursor-pointer items-center gap-4 px-5 py-3 text-left ${
                      picked ? "bg-[color-mix(in_oklab,var(--brand-2)_8%,transparent)]" : ""
                    } ${moved[item.id] ? "row-moved" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={picked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelect(item.id)}
                      aria-label={`Select ${id.title}`}
                      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--brand-2)]"
                    />

                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      {item.imageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumbUrl(item.imageUrl)}
                          onError={onThumbError(item.imageUrl)}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          role="button"
                          title="View photo"
                          onClick={(e) => {
                            e.stopPropagation();
                            const all = item.imageUrls && item.imageUrls.length ? item.imageUrls : [item.imageUrl as string];
                            setViewer({ photos: all, start: 0 });
                          }}
                          className="h-9 w-9 shrink-0 cursor-zoom-in rounded-md border border-border object-cover"
                        />
                      ) : (
                        /* No photo is a hairline square, not a grey chip with an
                           icon in it — the row should stay quiet. */
                        <span className="h-9 w-9 shrink-0 rounded-md border border-border" />
                      )}
                      <div className="min-w-0">
                        <p className={`truncate text-sm font-medium ${id.unnamed ? "mono" : ""}`}>
                          {id.title}
                        </p>
                        <p className="mono truncate text-[12px] text-muted-foreground">
                          {id.subtitle || "Unnamed"}
                        </p>
                      </div>
                    </div>

                    <div className="hidden w-28 shrink-0 md:block">
                      <Status status={item.status} />
                    </div>
                    <div className="mono hidden w-14 shrink-0 text-right text-sm font-semibold tabular-nums md:block">
                      {moved[item.id] ? (
                        /* Moved since the last look: the count runs from what it was, and the change stays
                           beside it ("+3", or "new" for a line that was not there) until the page is left. */
                        <>
                          <RollNumber value={item.quantity} from={moved[item.id].from ?? item.quantity} />
                          <span className="block text-[10px] font-medium text-[var(--brand-2)]">
                            {moved[item.id].from === null
                              ? "new"
                              : `${item.quantity - (moved[item.id].from as number) > 0 ? "+" : ""}${item.quantity - (moved[item.id].from as number)}`}
                          </span>
                        </>
                      ) : item.quantity}
                    </div>
                    <div className="hidden w-40 min-w-0 shrink-0 md:block">
                      <p className="truncate text-sm">{facilityName(item.facilityId) || "No site"}</p>
                      <p className="mono truncate text-[12px] text-muted-foreground">
                        {item.boxId ? `Box ${boxCode(item.boxId)}` : "Loose"}
                      </p>
                    </div>

                    <ChevronRight className="h-3.5 w-3.5 shrink-0 -translate-x-1 text-muted-foreground opacity-0 transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.16,1,0.30,1)] group-hover:translate-x-0 group-hover:opacity-100" />
                  </div>
                );
              })}

              {filtered.length === 0 && (
                <EmptyState
                  icon={Package}
                  title="Nothing matches"
                  description="Clear a filter, or import a CSV to put stock on the floor."
                />
              )}
            </Panel>
          ) : (
            <div className="reveal grid gap-px overflow-hidden rounded-md bg-border sm:grid-cols-2 lg:grid-cols-3">
              <div className="bg-background p-5">
                <p className="text-[12px] text-[var(--brand-2)]">
                  Loose
                </p>
                <p className="font-display mt-2 text-3xl font-bold tabular-nums tracking-[-0.03em]">
                  {boxCounts.loose || 0}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Not assigned to a box</p>
              </div>
              {boxes.map((b) => (
                <div key={String(b.id)} className="bg-background p-5">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="truncate text-[12px] text-muted-foreground">
                      {String(b.code || "Box")}
                    </p>
                    <span className="mono shrink-0 text-[11px] text-muted-foreground">
                      {String(b.category || "general")}
                    </span>
                  </div>
                  <p className="font-display mt-2 text-3xl font-bold tabular-nums tracking-[-0.03em]">
                    {boxCounts[String(b.id)] || 0}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {String(b.label || "No label")}
                  </p>
                </div>
              ))}
              {boxes.length === 0 && (
                <div className="col-span-full bg-background">
                  <EmptyState
                    icon={Boxes}
                    title="No boxes yet"
                    description="Create boxes under Boxes, then assign stock into them."
                  />
                </div>
              )}
            </div>
          )}

          {/* Known products that are no longer in stock. Kept apart from the
              live list so a search result can never be mistaken for stock. */}
          {histResults.length > 0 && (
            <section className="space-y-4">
              <Rule label="Seen before, not in stock" />
              <div className="grid gap-px overflow-hidden rounded-md bg-border sm:grid-cols-2">
                {histResults.map((h) => (
                  <div key={String(h.id)} className="bg-background p-4">
                    <p className="truncate text-sm font-medium">
                      {String(h.display_name || h.model_id || h.part_number || "Known product")}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {String(h.brand || "Unknown brand")}
                      {h.category ? ` · ${String(h.category)}` : ""}
                    </p>
                    <p className="mt-1.5 text-[12px] text-warning">
                      UPC {String(h.barcode)}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* ── Import ─────────────────────────────────────────────── */}
        <Modal
          open={showImport}
          onClose={() => {
            setShowImport(false);
            setImportData([]);
            setImportResult(null);
          }}
          title="Import CSV"
          subtitle="Model ID required · Qty optional"
        >
          {importResult ? (
            <div className="space-y-6">
              <div className="flex flex-wrap gap-x-10 gap-y-4">
                <Figure label="Added" value={importResult.added} tone="brand" />
                <Figure label="Updated" value={importResult.updated} />
                <Figure
                  label="Errors"
                  value={importResult.errors}
                  tone={importResult.errors ? "destructive" : undefined}
                />
              </div>
              <Action
                solid
                onClick={() => {
                  setShowImport(false);
                  setImportData([]);
                  setImportResult(null);
                }}
              >
                Done
              </Action>
            </div>
          ) : importData.length > 0 ? (
            <div className="space-y-5">
              <p className="text-sm text-muted-foreground">
                {importData.length} lines ready. First twenty shown.
              </p>
              <div className="panel max-h-64 overflow-y-auto">
                <div className="flex gap-4 border-b border-border px-4 py-2.5">
                  <ColHead className="flex-1">Model ID</ColHead>
                  <ColHead className="w-16 text-right">Qty</ColHead>
                </div>
                {importData.slice(0, 20).map((r, i) => (
                  <div key={i} className="row-line flex gap-4 px-4 py-2">
                    <span className="mono flex-1 truncate text-xs">{r.modelId}</span>
                    <span className="mono w-16 text-right text-xs tabular-nums">{r.quantity}</span>
                  </div>
                ))}
              </div>
              <div className="flex gap-3">
                <Action onClick={() => setImportData([])} className="flex-1">
                  Cancel
                </Action>
                <Action solid onClick={runImport} disabled={importing} className="flex-1">
                  {importing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  {importing ? "Importing" : `Import ${importData.length}`}
                </Action>
              </div>
            </div>
          ) : (
            <div className="space-y-4 text-center">
              <FileSpreadsheet className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">
                A CSV with a Model ID column. Qty is optional and defaults to one.
              </p>
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-primary px-5 py-2.5 text-[12px] text-primary-foreground shadow-[var(--btn-shadow)] transition-[transform,background-color] duration-300 ease-[cubic-bezier(0.16,1,0.30,1)] hover:-translate-y-0.5 hover:bg-primary-dark">
                <Upload className="h-3.5 w-3.5" /> Choose file
                <input type="file" accept=".csv" onChange={handleCsvFile} className="hidden" />
              </label>
            </div>
          )}
        </Modal>

        {/* ── Line detail ────────────────────────────────────────── */}
        <Drawer
          open={!!editItem}
          onClose={closePanel}
          title={editItem ? itemIdentity(editItem).title : ""}
          subtitle={editItem?.barcode ? (
            <span className="inline-flex items-center gap-1.5">
              {editItem.barcode}
              <Lock className="h-3 w-3 opacity-60" aria-hidden />
              <span className="text-[11px] opacity-70">
                {editItem.barcodeSource === "photo" ? "from a photo" : editItem.barcodeSource === "typed" ? "typed" : "scanned"}
              </span>
            </span>
          ) : ""}
          footer={
            editItem ? (
              <>
                {canDelete && (
                  <button
                    onClick={deleteItem}
                    aria-label="Delete this item"
                    className="shrink-0 rounded-md border border-destructive/40 p-2.5 text-destructive transition-colors duration-300 hover:bg-destructive/10"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
                <Action solid onClick={closePanel} className="flex-1">
                  Done
                </Action>
              </>
            ) : null
          }
        >
          {editItem && (
            <div className="space-y-6">
              <Field label={`Photos${(editItem.imageUrls || []).length ? ` (${(editItem.imageUrls || []).length})` : ""}`}>
                <div className="flex flex-wrap gap-2">
                  {(editItem.imageUrls || []).map((url, i) => (
                    <div key={`${url}-${i}`} className="group relative">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={thumbUrl(url)}
                        onError={onThumbError(url)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        role="button"
                        title="View photo"
                        onClick={() => setViewer({ photos: editItem.imageUrls || [url], start: i })}
                        className="h-28 w-28 cursor-zoom-in rounded-md border border-border object-cover transition-[border-color] duration-300 hover:border-[var(--brand-2)]"
                      />
                      {(i === 0 || (editItem.photoTypes?.[url] && editItem.photoTypes[url] !== "item")) && (
                        <span className="mono absolute bottom-1 left-1 rounded-sm bg-background/80 px-1.5 py-0.5 text-[10px]">
                          {editItem.photoTypes?.[url] === "upc" ? "Barcode" : editItem.photoTypes?.[url] === "label" ? "Label" : "Cover"}
                        </span>
                      )}
                      <button
                        onClick={() => removeImage(url)}
                        aria-label="Remove photo"
                        className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-destructive opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                  <label className="flex h-28 w-28 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border transition-colors duration-300 hover:border-[var(--brand-2)]">
                    {uploadingImg ? (
                      <Loader2 className="h-4 w-4 animate-spin text-[var(--brand-2)]" />
                    ) : (
                      <>
                        <Upload className="h-3.5 w-3.5 text-muted-foreground" />
                        <span className="mono text-[11px] text-muted-foreground">
                          Add
                        </span>
                      </>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleUploadImage}
                      className="hidden"
                      disabled={uploadingImg}
                    />
                  </label>
                </div>
              </Field>

              <LabelReader
                key={editItem.id}
                item={editItem}
                toast={toast}
                onRead={(readAt, flags) => applyItemChange({ ocrReadAt: readAt, ocrFlags: flags })}
                onApplied={(a) => {
                  const patch: Partial<Item> = { ocrFlags: [], ocrLastApply: { at: new Date().toISOString(), after: a } };
                  if ("display_name" in a) patch.displayName = (a.display_name ?? undefined) as string | undefined;
                  if ("brand" in a) patch.brand = (a.brand ?? undefined) as string | undefined;
                  if ("part_number" in a) patch.partNumber = (a.part_number ?? undefined) as string | undefined;
                  if ("label_text" in a) patch.labelText = a.label_text;
                  if ("barcode" in a) { patch.barcode = (a.barcode ?? "") as string; patch.barcodeSource = "photo"; }
                  applyItemChange(patch);
                  const next = { ...editItem, ...patch } as Item;
                  const bc = (next.barcode || next.modelId || "").trim();
                  if (orgId && bc) {
                    supabase.rpc("catalog_remember", {
                      p_org_id: orgId, p_barcode: bc, p_model_id: next.modelId || null, p_part_number: next.partNumber || null,
                      p_brand: next.brand || null, p_display_name: next.displayName || null,
                    }).then(() => {}, () => {});
                  }
                }}
                onUndone={(r) => {
                  const patch: Partial<Item> = { ocrLastApply: null };
                  if ("display_name" in r) patch.displayName = (r.display_name ?? undefined) as string | undefined;
                  if ("brand" in r) patch.brand = (r.brand ?? undefined) as string | undefined;
                  if ("part_number" in r) patch.partNumber = (r.part_number ?? undefined) as string | undefined;
                  if ("label_text" in r) patch.labelText = (r.label_text ?? null) as string | null;
                  if ("barcode" in r) { patch.barcode = (r.barcode ?? "") as string; patch.barcodeSource = null; }
                  applyItemChange(patch);
                }}
              />

              {/* Everything printed on the box label, read from a photo of it
                  in the app ("Read label" on the item). Found by search. */}
              {editItem.labelText ? (
                <Field label="Label text">
                  <p className="mono whitespace-pre-wrap rounded-md border border-border px-3 py-2 text-[12px] leading-relaxed">
                    {editItem.labelText}
                  </p>
                </Field>
              ) : null}

              <Field label="Name">
                <Input
                  key={`name-${editItem.id}`}
                  defaultValue={editItem.displayName || ""}
                  onBlur={(e) => saveField("display_name", e.target.value.trim())}
                  placeholder="Product name"
                />
              </Field>

              <div className="grid grid-cols-2 gap-4">
                <Field label="Make">
                  <Input
                    key={`brand-${editItem.id}`}
                    defaultValue={editItem.brand || ""}
                    onBlur={(e) => saveField("brand", e.target.value.trim())}
                    placeholder="Brand"
                  />
                </Field>
                <Field label="Model">
                  <Input
                    key={`part-${editItem.id}`}
                    defaultValue={editItem.partNumber || ""}
                    onBlur={(e) => saveField("part_number", e.target.value.trim())}
                    placeholder="Part number"
                  />
                </Field>
              </div>

              <Field label="Reorder point" hint="Blank uses the organisation default.">
                <Input
                  key={`reorder-${editItem.id}`}
                  type="number"
                  min={0}
                  defaultValue={editItem.reorderPoint ?? ""}
                  onBlur={(e) => saveReorderPoint(e.target.value)}
                  placeholder="Alert below this quantity"
                />
              </Field>

              <div className="grid grid-cols-3 gap-3">
                <Field label="Expiry">
                  <Input
                    key={`expiry-${editItem.id}`}
                    type="date"
                    defaultValue={editItem.expiryDate ?? ""}
                    onBlur={(e) => saveTracking("expiry_date", "expiryDate", e.target.value)}
                  />
                </Field>
                <Field label="Lot">
                  <Input
                    key={`lot-${editItem.id}`}
                    defaultValue={editItem.lotNumber ?? ""}
                    onBlur={(e) => saveTracking("lot_number", "lotNumber", e.target.value)}
                    placeholder="Optional"
                  />
                </Field>
                <Field label="Serial">
                  <Input
                    key={`serial-${editItem.id}`}
                    defaultValue={editItem.serialNumber ?? ""}
                    onBlur={(e) => saveTracking("serial_number", "serialNumber", e.target.value)}
                    placeholder="Optional"
                  />
                </Field>
              </div>

              {/* Typed here, saved when you leave the box. They were figures only,
                  shown just when a price existed, so an item could not be priced
                  from its own panel. */}
              <div className="grid grid-cols-2 gap-4 border-t border-border pt-5">
                <Field label="Cost (each)">
                  <Input
                    key={`cost-${editItem.id}`}
                    inputMode="decimal"
                    className="mono"
                    placeholder="$ 0.00"
                    defaultValue={editItem.costPrice != null ? Number(editItem.costPrice).toFixed(2) : ""}
                    onBlur={(e) => savePrice("cost_price", "costPrice", e.currentTarget)}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                    aria-label="Cost price"
                  />
                </Field>
                <Field label="Sells for (each)">
                  <Input
                    key={`sell-${editItem.id}`}
                    inputMode="decimal"
                    className="mono"
                    placeholder="$ 0.00"
                    defaultValue={editItem.sellingPrice != null ? Number(editItem.sellingPrice).toFixed(2) : ""}
                    onBlur={(e) => savePrice("selling_price", "sellingPrice", e.currentTarget)}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                    aria-label="Sale price"
                  />
                </Field>
              </div>

              {editItem.description && (
                <Field label="Description">
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {editItem.description}
                  </p>
                </Field>
              )}

              <Field label="Quantity">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    value={editQty}
                    onChange={(e) => setEditQty(parseInt(e.target.value) || 0)}
                    className="w-28"
                    aria-label="Quantity"
                  />
                  {editQty !== editItem.quantity && (
                    <Action onClick={saveQuantity} className="px-3 py-2">
                      <Save className="h-3.5 w-3.5" /> Save
                    </Action>
                  )}
                </div>
              </Field>

              <Field label="Site">
                <Select
                  value={editItem.facilityId || ""}
                  onChange={(e) => moveToFacility(e.target.value || null)}
                >
                  <option value="">No site</option>
                  {(facilities || []).map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="Box">
                <Select
                  value={editItem.boxId || ""}
                  onChange={(e) => moveToBox(e.target.value || null)}
                >
                  <option value="">Loose (no box)</option>
                  {boxes
                    .filter(
                      (b) => !editItem.facilityId || !b.facility_id || b.facility_id === editItem.facilityId
                    )
                    .map((b) => (
                      <option key={String(b.id)} value={String(b.id)}>
                        {String(b.code || "Box")}
                        {b.label ? ` — ${String(b.label)}` : ""}
                      </option>
                    ))}
                </Select>
              </Field>

              <Field label="Status">
                <div className="flex flex-wrap gap-2">
                  {["available", "reserved", "sold"].map((s) => (
                    <Chip
                      key={s}
                      on={editItem.status === s}
                      onClick={() => updateStatus(editItem, s)}
                    >
                      {s}
                    </Chip>
                  ))}
                </div>
              </Field>

              <StockHistory key={`h-${editItem.id}`} itemId={editItem.id} />
            </div>
          )}
        </Drawer>
      </PageShell>
      {viewer && <PhotoViewer photos={viewer.photos} start={viewer.start} onClose={() => setViewer(null)} />}
    </AdminGuard>
  );
}
