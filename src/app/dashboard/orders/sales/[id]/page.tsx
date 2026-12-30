"use client";

/**
 * One sales order. Draft: everything is editable. Sent: the units are
 * reserved and the order is locked (back to draft to change it). Void: kept,
 * with its reason, and its units released.
 *
 * The page shows totals as you type, but the database works them out again on
 * every save (sales_order_save), so what is stored never depends on this page.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, Copy, Loader2, Plus, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/components/Toast";
import SalesGuard from "@/components/SalesGuard";
import { CustomerModal } from "@/components/sales/SalesModals";
import PageShell from "@/components/page-shell";
import { Panel, ColHead, CrateSkeleton } from "@/components/console/surfaces";
import { Action, Field, Input, Modal, Select, Textarea } from "@/components/console/controls";
import {
  centsToInput, createInvoice, createSalesOrder, customerAddresses, dueFromTerms, fmtDate, fmtMoney, invoiceState, saveSalesOrder, sendSalesOrder,
  STATUS_LABEL, STATUS_TONE, suggestParts, taxLine, taxOn, toCents, todayIso, unsendSalesOrder, voidSalesOrder, why,
  type BillingCompany, type Customer, type CustomerAddress, type SalesInvoice, type SalesLine, type SalesOrder,
} from "@/lib/sales";
import ImportLinesButton from "@/components/sales/ImportLines";
import type { ImportLine } from "@/lib/importLines";

type EditLine = SalesLine & { key: string; priceText: string; qtyText?: string };
type Stock = Record<string, { quantity: number; status: string }>;

let keySeq = 0;
const nextKey = () => `l${++keySeq}`;

export default function SalesOrderPage() {
  return (
    <SalesGuard>
      <SalesOrderEditor />
    </SalesGuard>
  );
}

function SalesOrderEditor() {
  const { id } = useParams<{ id: string }>();
  const { orgId } = useAuth();
  const { toast } = useToast();

  const [order, setOrder] = useState<SalesOrder | null>(null);
  const [lines, setLines] = useState<EditLine[]>([]);
  const [companies, setCompanies] = useState<BillingCompany[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [stock, setStock] = useState<Stock>({});
  const [freightText, setFreightText] = useState("");
  const [taxText, setTaxText] = useState("");
  const [taxLabel, setTaxLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [shipSame, setShipSame] = useState(true);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);   // the customer's other saved addresses
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState("");
  const [addCustomer, setAddCustomer] = useState(false);
  const [invoices, setInvoices] = useState<Pick<SalesInvoice, "id" | "number" | "status" | "due_on" | "issued_on">[]>([]);
  const [invOpen, setInvOpen] = useState(false);
  const [issuedOn, setIssuedOn] = useState(todayIso());
  const router = useRouter();

  /* Fast entry: one row at the bottom, Enter adds the item and goes back to
     the first box, and the order saves itself a moment after each item. */
  const [quick, setQuick] = useState({ desc: "", part: "", qty: "1", price: "" });
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const descRef = useRef<HTMLInputElement>(null);
  const changeSeq = useRef(0);
  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveRef = useRef<(quiet?: boolean) => Promise<boolean>>(async () => false);
  const busyRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!orgId || !id) return;
    const [o, l, c, b, i] = await Promise.all([
      supabase.from("sales_orders").select("*").eq("id", id).maybeSingle(),
      supabase.from("sales_order_lines").select("*").eq("order_id", id).order("sort"),
      supabase.from("customers").select("*").eq("org_id", orgId).order("name"),
      supabase.from("billing_companies").select("*").eq("org_id", orgId).order("name"),
      supabase.from("sales_invoices").select("id, number, status, due_on, issued_on").eq("order_id", id).order("created_at", { ascending: false }),
    ]);
    if (o.error || !o.data) { setLoading(false); return; }
    const ord = o.data as SalesOrder;
    setOrder(ord);
    setShipSame(!ord.ship_to_name && !ord.ship_to_address);
    setInvoices((i.data || []) as typeof invoices);
    setFreightText(centsToInput(Number(ord.freight_cents)));
    setTaxText(ord.tax_rate != null ? String(Number(ord.tax_rate)) : "");
    setTaxLabel(ord.tax_label || "");
    const ls = (l.data || []) as SalesLine[];
    /* Keys kept by position, so a reload after Save updates the rows in place
       instead of rebuilding all of them (which moved the page). */
    setLines((prev) => ls.map((x, n) => ({ ...x, unit_price_cents: x.unit_price_cents == null ? null : Number(x.unit_price_cents), key: prev[n]?.key ?? nextKey(), priceText: centsToInput(x.unit_price_cents == null ? null : Number(x.unit_price_cents)) })));
    setCustomers((c.data || []) as Customer[]);
    setCompanies((b.data || []) as BillingCompany[]);
    const ids = ls.map((x) => x.source_item_id).filter(Boolean) as string[];
    if (ids.length) {
      const { data: inv } = await supabase.from("inventory").select("id, quantity, status").in("id", ids);
      const m: Stock = {};
      for (const r of inv || []) m[r.id] = { quantity: Number(r.quantity) || 0, status: r.status || "available" };
      setStock(m);
    } else setStock({});
    setDirty(false);
    setLoading(false);
  }, [id, orgId]);

  useEffect(() => { load(); }, [load]);

  const editable = order?.status === "draft";
  const freight = toCents(freightText) ?? 0;
  const subtotal = lines.reduce((n, l) => n + l.quantity * (l.unit_price_cents ?? 0), 0);
  const taxRate = taxText.trim() === "" ? null : Number(taxText.replace(/[^\d.]/g, ""));
  const taxBad = taxRate != null && (!Number.isFinite(taxRate) || taxRate <= 0 || taxRate > 25 || Math.round(taxRate * 1000) !== taxRate * 1000);
  const tax = editable ? (taxBad ? 0 : taxOn(subtotal, taxRate)) : Number(order?.tax_cents || 0);
  const total = subtotal + freight + tax;

  /* What stops this order being sent, in plain words, per line. */
  const problems = useMemo(() => {
    const out: Record<string, string> = {};
    for (const l of lines) {
      if (l.unit_price_cents == null) out[l.key] = "needs a price";
      if (editable && l.source_item_id) {
        const s = stock[l.source_item_id];
        if (!s || s.status !== "available") out[l.key] = "no longer available";
        else if (l.quantity > s.quantity) out[l.key] = `only ${s.quantity} in stock`;
      }
    }
    return out;
  }, [lines, stock, editable]);
  const unpriced = lines.filter((l) => l.unit_price_cents == null).length;
  const unitsTotal = lines.reduce((n, l) => n + l.quantity, 0);
  const blocked = Object.keys(problems).length > 0 || !order?.customer_id || lines.length === 0;

  /* Pricing a long order is: type, Enter, type, Enter. Tab used to land on
     the line's remove button and then the next quantity, so the next price
     typed went into the quantity (9 units became 1). The remove button is out
     of the Tab order now, and Enter goes to the next line's price. */
  const nextPriceOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const all = [...document.querySelectorAll<HTMLInputElement>('input[aria-label="Sale price"]')];
    const next = all[all.indexOf(e.currentTarget) + 1];
    if (next) { next.focus(); next.select(); } else e.currentTarget.blur();
  };
  /* markDirty false: only tidying how a value shows on leaving the box. */
  const setLine = (key: string, patch: Partial<EditLine>, markDirty = true) => {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
    if (markDirty) setDirty(true);
  };

  /* Unsaved prices were dropped without a word on refresh, closing the tab or
     clicking a link in the menu. Now each of those asks first. */
  useEffect(() => {
    if (!dirty) return;
    const LEAVE = "This order has changes that are not saved. Leave without saving?";
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const to = new URL(a.href, location.href);
      if (to.origin !== location.origin || to.pathname === location.pathname) return;
      if (!window.confirm(LEAVE)) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);
  const customerId = order?.customer_id || null;
  useEffect(() => {
    let live = true;
    (customerId ? customerAddresses(customerId) : Promise.resolve([])).then((r) => { if (live) setAddresses(r); });
    return () => { live = false; };
  }, [customerId]);

  const setField = (patch: Partial<SalesOrder>) => {
    setOrder((o) => (o ? { ...o, ...patch } : o));
    setDirty(true);
  };

  const payloadLines = (): SalesLine[] =>
    lines.map((l) => ({
      source_item_id: l.source_item_id, description: l.description.trim() || "Item",
      part_number: l.part_number, brand: l.brand, quantity: Math.max(1, Math.round(l.quantity) || 1),
      unit_price_cents: l.unit_price_cents,
    }));

  const save = async (quiet = false) => {
    if (!order) return false;
    setBusy("save");
    const seq = changeSeq.current;
    try {
      await saveSalesOrder(order.id, {
        customer_id: order.customer_id || "", billing_company_id: order.billing_company_id,
        customer_po: order.customer_po || "", notes: order.notes || "", terms: order.terms,
        freight_cents: freight, tax_rate: taxRate == null ? "" : taxRate, tax_label: taxLabel.trim(),
        ship_to_name: shipSame ? "" : order.ship_to_name || "", ship_to_address: shipSame ? "" : order.ship_to_address || "",
        ship_date: order.ship_date || "", tracking_no: order.tracking_no || "", job_number: order.job_number || "",
        bill_to_address: order.bill_to_address || "",
      }, payloadLines());
      if (!quiet) toast("Draft saved", "success");
      setSavedAt(new Date());
      /* More was typed while this was saving (fast entry): keep what is on
         screen. The next save carries it; reloading now would drop it. */
      if (changeSeq.current !== seq) return true;
      /* The reload replaces every line, which threw the page back to the top:
         saving at line 300 meant scrolling all the way down again. */
      const y = window.scrollY;
      await load();
      requestAnimationFrame(() => { if (Math.abs(window.scrollY - y) > 2) window.scrollTo({ top: y, behavior: "instant" }); });
      return true;
    } catch (e) {
      toast(`Not saved: ${why(e)}`, "error");
      return false;
    } finally { setBusy(null); }
  };

  useEffect(() => { saveRef.current = save; busyRef.current = busy; });
  useEffect(() => { changeSeq.current += 1; }, [lines, order, freightText, taxText, taxLabel, shipSame]);
  useEffect(() => () => { if (autoTimer.current) clearTimeout(autoTimer.current); }, []);

  const scheduleAutosave = () => {
    if (autoTimer.current) clearTimeout(autoTimer.current);
    const run = async () => {
      if (busyRef.current) { autoTimer.current = setTimeout(run, 400); return; }
      await saveRef.current(true);
    };
    autoTimer.current = setTimeout(run, 700);
  };

  const [fillNote, setFillNote] = useState("");
  /* Typing a part number fills the description and price from what was billed before (same customer's price first,
     then the last price billed, then the stock price). Only empty boxes are filled, and it says so. */
  const fillFromPart = async () => {
    const part = quick.part.trim();
    if (!part || !order || (quick.desc.trim() && quick.price.trim())) return null;
    try {
      const s = (await suggestParts(order.id, [part]))[0];
      if (!s) { setFillNote(""); return null; }
      setQuick((q) => ({
        ...q,
        desc: q.desc.trim() ? q.desc : (s.description ?? q.desc),
        price: q.price.trim() || s.unit_price_cents == null ? q.price : centsToInput(s.unit_price_cents),
      }));
      setFillNote(`Filled from ${s.price_source === "stock price" ? "your stock" : "an earlier invoice"}${s.price_source ? ` (price: ${s.price_source})` : ""}. Change it if it differs.`);
      return s;
    } catch { return null; }
  };
  const quickAdd = async () => {
    let desc = quick.desc.trim();
    let cents = toCents(quick.price);
    if (!desc && quick.part.trim()) {
      const s = await fillFromPart();
      if (s?.description) { desc = s.description; if (cents == null && s.unit_price_cents != null) cents = s.unit_price_cents; }
    }
    if (!desc) { descRef.current?.focus(); return; }
    setFillNote("");
    const qty = Math.max(1, parseInt(quick.qty, 10) || 1);
    setLines((prev) => [...prev, {
      key: nextKey(), source_item_id: null, description: desc.slice(0, 300), part_number: quick.part.trim() || null,
      brand: null, quantity: qty, unit_price_cents: cents, priceText: centsToInput(cents),
    }]);
    setDirty(true);
    setLastAdded(`${desc} · ${qty} × ${cents == null ? "no price yet" : fmtMoney(cents)}`);
    setQuick({ desc: "", part: "", qty: "1", price: "" });
    scheduleAutosave();
    descRef.current?.focus();
  };
  /* Lines from a spreadsheet: put on the order like typed ones, then the autosave runs. */
  const importLines = (list: ImportLine[]) => {
    setLines((prev) => [...prev, ...list.map((l) => ({
      key: nextKey(), source_item_id: null, description: l.description, part_number: l.part || null,
      brand: null, quantity: l.qty, unit_price_cents: l.cents, priceText: centsToInput(l.cents),
    }))]);
    setDirty(true);
    setLastAdded(`${list.length} item${list.length === 1 ? "" : "s"} from a spreadsheet`);
    scheduleAutosave();
  };
  const quickKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); quickAdd(); }
  };

  const send = async () => {
    if (!order) return;
    if (dirty && !(await save(true))) return;
    setBusy("send");
    try {
      await sendSalesOrder(order.id);
      toast(`${order.number} sent - the units are reserved`, "success");
      await load();
    } catch (e) { toast(`Not sent: ${why(e)}`, "error"); } finally { setBusy(null); }
  };

  const unsend = async () => {
    if (!order) return;
    setBusy("unsend");
    try {
      await unsendSalesOrder(order.id);
      toast("Back to draft - the units are released", "success");
      await load();
    } catch (e) { toast(why(e), "error"); } finally { setBusy(null); }
  };

  const doVoid = async () => {
    if (!order || !voidReason.trim()) return;
    setBusy("void");
    try {
      await voidSalesOrder(order.id, voidReason.trim());
      toast(`${order.number} voided`, "success");
      setVoidOpen(false);
      await load();
    } catch (e) { toast(why(e), "error"); } finally { setBusy(null); }
  };

  if (loading) {
    return (
      <PageShell title="Sales order" subtitle="Opening it.">
        <CrateSkeleton className="h-64 w-full" />
      </PageShell>
    );
  }
  if (!order) {
    return (
      <PageShell title="Sales order" subtitle="Not found.">
        <Link href="/dashboard/orders/sales" className="text-sm text-[var(--brand-2)] hover:underline">Back to sales orders</Link>
      </PageShell>
    );
  }

  const company = companies.find((c) => c.id === order.billing_company_id);
  const customer = customers.find((c) => c.id === order.customer_id);
  const liveInvoice = invoices.find((v) => v.status !== "void");

  /* A new draft from this one. The server only starts an order from stock
     that is available now, so it starts from one such line and then gets the
     full copy of the lines; any line no longer in stock shows its warning on
     the new draft, and nothing is reserved until it is sent. */
  const duplicate = async () => {
    const seed = lines.find((l) => l.source_item_id && stock[l.source_item_id]?.status === "available" && stock[l.source_item_id].quantity > 0);
    if (!seed?.source_item_id) { toast("None of these items are in stock now, so there is nothing to start a copy from.", "error"); return; }
    setBusy("dup");
    try {
      const newId = await createSalesOrder(order.billing_company_id, order.customer_id, [{ id: seed.source_item_id, qty: 1 }]);
      await saveSalesOrder(newId, {
        customer_id: order.customer_id || "", billing_company_id: order.billing_company_id, customer_po: "",
        notes: order.notes || "", terms: order.terms, freight_cents: Number(order.freight_cents) || 0,
      }, payloadLines());
      toast(`Copied ${order.number} into a new draft`, "success");
      router.push(`/dashboard/orders/sales/${newId}`);
    } catch (e) {
      toast(`Not copied: ${why(e)}`, "error");
      setBusy(null);
    }
  };

  const doInvoice = async () => {
    setBusy("invoice");
    try {
      const invId = await createInvoice(order.id, issuedOn);
      toast("Invoice created - the units are marked sold", "success");
      router.push(`/dashboard/invoices/sales/${invId}`);
    } catch (e) {
      toast(`Invoice not created: ${why(e)}`, "error");
      setBusy(null);
    }
  };

  return (
    <PageShell
      title="Sales order"
      subtitle={
        <span className="flex flex-wrap items-center gap-2">
          <Link href="/dashboard/orders/sales" className="hover:underline">Sales orders</Link>
          <span>/</span>
          <span className="mono font-semibold text-foreground">{order.number}</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_TONE[order.status]}`}>{STATUS_LABEL[order.status]}</span>
        </span>
      }
      actions={
        <div className="flex flex-wrap gap-2">
          {!dirty && !order.storefront_order_id && (
            <Action onClick={duplicate} disabled={!!busy} title="Start a new draft with the same customer, lines and prices">
              {busy === "dup" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />} Duplicate
            </Action>
          )}
          {(order.status === "draft" || order.status === "sent") && (
            <Action onClick={() => { setVoidReason(""); setVoidOpen(true); }} disabled={!!busy}>Void</Action>
          )}
          {order.status === "sent" && (
            <>
              <Action onClick={unsend} disabled={!!busy}>{busy === "unsend" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}Back to draft</Action>
              <Action solid onClick={() => { setIssuedOn(todayIso()); setInvOpen(true); }} disabled={!!busy}>Create invoice</Action>
            </>
          )}
          {(order.status === "invoiced" || order.status === "paid") && liveInvoice && (
            <Link href={`/dashboard/invoices/sales/${liveInvoice.id}`}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-[var(--btn-shadow)]">
              Open invoice {liveInvoice.number}
            </Link>
          )}
          {editable && <ImportLinesButton onImport={importLines} disabled={!!busy} orderId={order.id} />}
          {editable && (
            <>
              <Action onClick={() => save()} disabled={!!busy || !dirty || taxBad}>{busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}Save draft</Action>
              <Action solid onClick={send} disabled={!!busy || blocked || taxBad}
                title={blocked ? "Fix the lines marked below first" : "Reserve the units and mark this order sent"}>
                {busy === "send" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}Mark sent
              </Action>
            </>
          )}
        </div>
      }
    >
      <div className="grid items-start gap-5 xl:grid-cols-[1fr_22rem]">
        <Panel className="min-w-0 overflow-clip">
          {/* Who and by whom */}
          <div className="grid gap-4 border-b border-border p-5 md:grid-cols-2">
            <Field label="Bill to (customer)">
              {editable ? (
                <div className="flex gap-2">
                  <Select value={order.customer_id || ""} onChange={(e) => setField({ customer_id: e.target.value || null, bill_to_address: null })} aria-label="Customer">
                    <option value="">Choose a customer</option>
                    {customers.filter((c) => !c.archived).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                  <Action onClick={() => setAddCustomer(true)} aria-label="Add a customer" className="px-3"><Plus className="h-4 w-4" /></Action>
                </div>
              ) : <p className="text-sm font-medium">{customer?.name || "No customer"}</p>}
              {customer ? (
                <p className="mt-1.5 text-[12px] text-muted-foreground">
                  {customer.w9_url
                    ? <span className="mr-2 rounded-full bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">W-9 on file</span>
                    : <span className="mr-2 rounded-full bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-700 dark:text-amber-300">No W-9</span>}
                  {[customer.email, customer.terms].filter(Boolean).join(" · ")}
                </p>
              ) : null}
              {customer && addresses.length > 0 && editable ? (
                <Select className="mt-2" aria-label="Bill To address"
                  value={addresses.find((a) => a.address === order.bill_to_address)?.id || ""}
                  onChange={(e) => setField({ bill_to_address: addresses.find((a) => a.id === e.target.value)?.address || null })}>
                  <option value="">{customer.billing_address ? `Main address: ${customer.billing_address.split("\n")[0]}` : "Main address (none on file)"}</option>
                  {addresses.map((a) => <option key={a.id} value={a.id}>{a.label}: {a.address.split("\n")[0]}</option>)}
                </Select>
              ) : null}
              {order.bill_to_address ? <p className="mt-1.5 whitespace-pre-line text-[12px] text-muted-foreground">Bills to: {order.bill_to_address}</p> : null}
            </Field>
            <Field label="Billed by (our company)">
              {editable ? (
                <Select value={order.billing_company_id} onChange={(e) => setField({ billing_company_id: e.target.value })} aria-label="Our company">
                  {companies.filter((c) => !c.archived || c.id === order.billing_company_id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              ) : <p className="text-sm font-medium">{company?.name}</p>}
            </Field>
            <Field label="Customer PO (optional)">
              {editable
                ? <Input value={order.customer_po || ""} onChange={(e) => setField({ customer_po: e.target.value })} placeholder="Their reference" />
                : <p className="text-sm">{order.customer_po || "—"}</p>}
            </Field>
            <Field label="Payment terms">
              {editable
                ? <Input value={order.terms} onChange={(e) => setField({ terms: e.target.value })} placeholder="Net 30" />
                : <p className="text-sm">{order.terms}</p>}
            </Field>
            <Field label="Ship to">
              {editable ? (
                <div className="space-y-2">
                  <label className="flex items-center gap-2 text-[13px]">
                    <input type="checkbox" checked={shipSame} onChange={(e) => { setShipSame(e.target.checked); setDirty(true); }} className="h-4 w-4" />
                    Same as Bill To
                  </label>
                  {!shipSame ? (
                    <>
                      {addresses.length > 0 ? (
                        <Select value="" aria-label="Use a saved address for Ship To"
                          onChange={(e) => { const a = addresses.find((x) => x.id === e.target.value); if (a) setField({ ship_to_name: a.name || customer?.name || "", ship_to_address: a.address }); }}>
                          <option value="">Use a saved address</option>
                          {addresses.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                        </Select>
                      ) : null}
                      <Input value={order.ship_to_name || ""} onChange={(e) => setField({ ship_to_name: e.target.value })} placeholder="Name" maxLength={200} aria-label="Ship to name" />
                      <textarea value={order.ship_to_address || ""} onChange={(e) => setField({ ship_to_address: e.target.value })} placeholder="Address" maxLength={500} rows={3}
                        aria-label="Ship to address" className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm" />
                    </>
                  ) : null}
                </div>
              ) : <p className="whitespace-pre-line text-sm">{order.ship_to_name || order.ship_to_address ? [order.ship_to_name, order.ship_to_address].filter(Boolean).join("\n") : "Same as Bill To"}</p>}
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Ship date">
                {editable
                  ? <Input type="date" value={order.ship_date || ""} onChange={(e) => setField({ ship_date: e.target.value || null })} />
                  : <p className="text-sm">{order.ship_date ? fmtDate(order.ship_date) : "—"}</p>}
              </Field>
              <Field label="Tracking no.">
                {editable
                  ? <Input value={order.tracking_no || ""} onChange={(e) => setField({ tracking_no: e.target.value })} maxLength={60} />
                  : <p className="text-sm">{order.tracking_no || "—"}</p>}
              </Field>
              <Field label="Job number">
                {editable
                  ? <Input value={order.job_number || ""} onChange={(e) => setField({ job_number: e.target.value })} maxLength={60} />
                  : <p className="text-sm">{order.job_number || "—"}</p>}
              </Field>
            </div>
          </div>

          {/* Lines */}
          <div className="hidden items-center gap-3 border-b border-border px-5 py-2.5 lg:flex">
            <ColHead className="min-w-0 flex-1">Item</ColHead>
            <ColHead className="w-24 shrink-0 text-right">Qty</ColHead>
            <ColHead className="w-32 shrink-0 text-right">Sale price</ColHead>
            <ColHead className="w-28 shrink-0 text-right">Line</ColHead>
            <span className="w-6 shrink-0" />
          </div>
          {lines.map((l, idx) => {
            const p = problems[l.key];
            const s = l.source_item_id ? stock[l.source_item_id] : undefined;
            return (
              <div key={l.key} className="row-line flex flex-wrap items-center gap-3 px-5 py-3 lg:flex-nowrap">
                <div className="min-w-0 flex-1 basis-full lg:basis-auto">
                  {editable && !l.source_item_id
                    ? <Input value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} placeholder="Description" />
                    : <p className="truncate text-sm font-medium">{l.description}</p>}
                  <p className="mono truncate text-[12px] text-muted-foreground">
                    {[`#${idx + 1}`, l.part_number, l.brand, l.source_item_id && editable && s ? `${s.quantity} in stock` : null, !l.source_item_id ? "custom line" : null].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <div className="w-24 shrink-0">
                  {editable
                    ? <Input type="number" min={1} value={l.qtyText ?? l.quantity} aria-label="Quantity"
                        onChange={(e) => setLine(l.key, { qtyText: e.target.value, quantity: Math.max(1, parseInt(e.target.value, 10) || 1) })}
                        onBlur={() => setLine(l.key, { qtyText: undefined }, false)}
                        className={`mono text-right ${p && p.includes("stock") ? "border-destructive" : ""}`} />
                    : <p className="mono text-right text-sm">{l.quantity}</p>}
                </div>
                <div className="w-32 shrink-0">
                  {editable
                    ? <Input value={l.priceText} inputMode="decimal" aria-label="Sale price" placeholder="$ —"
                        onChange={(e) => setLine(l.key, { priceText: e.target.value, unit_price_cents: toCents(e.target.value) })}
                        onBlur={() => setLine(l.key, { priceText: centsToInput(l.unit_price_cents) }, false)}
                        onKeyDown={nextPriceOnEnter}
                        className={`mono text-right ${l.unit_price_cents == null ? "border-amber-500 bg-amber-500/5" : ""}`} />
                    : <p className="mono text-right text-sm">{fmtMoney(l.unit_price_cents)}</p>}
                </div>
                <div className="w-28 shrink-0 text-right">
                  {p ? <span className={`text-[12px] font-semibold ${p.includes("price") ? "text-amber-700 dark:text-amber-300" : "text-destructive"}`}>{p}</span>
                     : <span className="mono text-sm">{fmtMoney(l.quantity * (l.unit_price_cents ?? 0))}</span>}
                </div>
                <div className="w-6 shrink-0">
                  {editable ? (
                    <button onClick={() => { setLines((prev) => prev.filter((x) => x.key !== l.key)); setDirty(true); }}
                      aria-label={`Remove ${l.description}`} tabIndex={-1} className="text-muted-foreground hover:text-destructive"><X className="h-4 w-4" /></button>
                  ) : null}
                </div>
              </div>
            );
          })}
          {editable && (
            <div className="sticky bottom-0 z-10 border-t border-border bg-card/95 p-4 backdrop-blur">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
                <span className="font-semibold text-foreground">Add another item</span>
                <span aria-live="polite">
                  <span className="mono font-semibold text-foreground">{lines.length}</span> {lines.length === 1 ? "item" : "items"} ·{" "}
                  <span className="mono font-semibold text-foreground">{unitsTotal}</span> units ·{" "}
                  <span className="mono font-semibold text-foreground">{fmtMoney(subtotal)}</span> ·{" "}
                  {busy === "save" ? "saving…" : dirty ? "not saved yet" : savedAt ? `all saved at ${savedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "all saved"}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap">
                <Input ref={descRef} value={quick.desc} onChange={(e) => setQuick((q) => ({ ...q, desc: e.target.value }))} onKeyDown={quickKey}
                  placeholder="Description" aria-label="New item description" maxLength={300} className="min-w-0 flex-1 basis-full lg:basis-auto" />
                <Input value={quick.part} onChange={(e) => setQuick((q) => ({ ...q, part: e.target.value }))} onKeyDown={quickKey}
                  placeholder="Part #" aria-label="New item part number" maxLength={60} className="mono w-full sm:w-36" onBlur={fillFromPart} />
                <Input value={quick.qty} onChange={(e) => setQuick((q) => ({ ...q, qty: e.target.value.replace(/[^\d]/g, "") }))} onKeyDown={quickKey}
                  onFocus={(e) => e.currentTarget.select()} inputMode="numeric" placeholder="Qty" aria-label="New item quantity" className="mono w-20 text-right" />
                <Input value={quick.price} onChange={(e) => setQuick((q) => ({ ...q, price: e.target.value }))} onKeyDown={quickKey}
                  inputMode="decimal" placeholder="$ price" aria-label="New item price" className="mono w-28 text-right" />
                <Action solid onClick={quickAdd} aria-label="Add this item"><Plus className="h-3.5 w-3.5" /> Add</Action>
              </div>
              <p className="mt-2 text-[12px] text-muted-foreground">
                {lastAdded ? <>Last added: <span className="text-foreground">{lastAdded}</span>. </> : null}
                {fillNote ? <span className="mr-2 font-semibold text-[var(--brand-2)]">{fillNote}</span> : null}Press Enter to add. The order saves by itself.{" "}
                <Link href="/dashboard/inventory" className="underline-offset-2 hover:underline">Adding stock from Inventory instead?</Link>
              </p>
            </div>
          )}
        </Panel>

        {/* Totals and what is in the way. Stays in view down a long order, with
            Save in it: the only Save was at the top, thousands of pixels up
            from the 300th line. */}
        <div className="space-y-4 lg:sticky lg:top-20 lg:self-start">
          {editable && dirty ? (
            <Action solid onClick={() => save()} disabled={!!busy || taxBad} className="w-full justify-center">
              {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}Save draft
            </Action>
          ) : null}
          <Panel className="p-5">
            <div className="flex justify-between py-1.5 text-sm"><span>Subtotal</span><span className="mono">{fmtMoney(subtotal)}</span></div>
            <div className="flex items-center justify-between gap-3 py-1.5 text-sm">
              <span>Freight</span>
              {editable
                ? <Input value={freightText} inputMode="decimal" aria-label="Freight" placeholder="0.00" className="mono w-28 text-right"
                    onChange={(e) => { setFreightText(e.target.value); setDirty(true); }} onBlur={() => setFreightText(centsToInput(toCents(freightText) ?? 0))} />
                : <span className="mono">{fmtMoney(order.freight_cents)}</span>}
            </div>
            {editable ? (
              <div className="space-y-2 py-1.5">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span>Sales tax</span>
                  <span className="flex items-center gap-1.5">
                    <Input value={taxText} inputMode="decimal" aria-label="Sales tax rate in percent" placeholder="none" aria-invalid={taxBad}
                      className={`mono w-20 text-right ${taxBad ? "border-destructive" : ""}`}
                      onChange={(e) => { setTaxText(e.target.value); setDirty(true); }} />
                    <span className="text-muted-foreground">%</span>
                    <span className="mono w-20 text-right">{fmtMoney(tax)}</span>
                  </span>
                </div>
                {taxRate != null ? (
                  <Input value={taxLabel} aria-label="Tax name on the invoice" placeholder="Sales tax" maxLength={60} className="text-[13px]"
                    onChange={(e) => { setTaxLabel(e.target.value); setDirty(true); }} />
                ) : null}
                <p className={`text-[11.5px] ${taxBad ? "text-destructive" : "text-muted-foreground"}`}>
                  {taxBad ? "A rate above 0% and up to 25%, e.g. 6.625." : "On the items only, never on freight. Leave empty for no tax (resale or exempt)."}
                </p>
              </div>
            ) : Number(order.tax_cents) > 0 ? (
              <div className="flex justify-between py-1.5 text-sm"><span>{taxLine(order.tax_label, order.tax_rate)}</span><span className="mono">{fmtMoney(order.tax_cents)}</span></div>
            ) : (
              <div className="flex justify-between py-1.5 text-sm text-muted-foreground"><span>Sales tax</span><span>none</span></div>
            )}
            <div className="mt-2 flex items-baseline justify-between border-t border-border pt-3">
              <span className="font-display text-lg font-bold">Total</span>
              <span className="font-display text-2xl font-bold tracking-[-0.03em]">{fmtMoney(total)}</span>
            </div>
          </Panel>

          {editable && blocked ? (
            <div className="flex gap-2 rounded-md bg-amber-500/10 p-3 text-[13px] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Before this can be sent:{" "}
                {[
                  !order.customer_id && "choose the customer",
                  unpriced && `${unpriced} line${unpriced === 1 ? "" : "s"} need${unpriced === 1 ? "s" : ""} a sale price`,
                  Object.values(problems).some((x) => x.includes("stock") || x.includes("available")) && "some quantities are more than is in stock",
                  lines.length === 0 && "add at least one line",
                ].filter(Boolean).join("; ")}.
              </span>
            </div>
          ) : null}
          <p className="rounded-md bg-[color-mix(in_oklab,var(--brand-2)_8%,transparent)] p-3 text-[13px] text-[var(--brand-2)]">
            {order.storefront_order_id
              ? "From a storefront order: for billing only. The storefront order keeps its units, so sending or invoicing this changes no stock."
              : order.status === "draft" && "Draft: nothing is reserved yet. Mark sent reserves the units."}
            {!order.storefront_order_id && order.status === "sent" && "Sent: these units are reserved for this order. Back to draft or Void releases them."}
            {order.status === "void" && `Void: ${order.void_reason || "no reason given"}. The units were released.`}
            {order.status === "invoiced" && (order.storefront_order_id ? " Invoiced." : "Invoiced: the units are sold. Void the invoice to undo.")}
            {order.status === "paid" && (order.storefront_order_id ? " Paid." : "Paid: the invoice has been paid.")}
          </p>
          {invoices.length > 0 && (
            <Panel className="p-5">
              <p className="mb-2 text-[12px] text-muted-foreground">Invoices for this order</p>
              <ul className="space-y-1.5">
                {invoices.map((v) => {
                  const st = invoiceState(v);
                  return (
                    <li key={v.id}>
                      <Link href={`/dashboard/invoices/sales/${v.id}`} className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 -mx-2 hover:bg-muted">
                        <span className="mono text-[13px] font-semibold">{v.number}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.tone}`}>{st.label}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </Panel>
          )}
          <Panel className="p-5">
            <Field label="Notes on the order">
              {editable
                ? <Textarea rows={3} value={order.notes || ""} onChange={(e) => setField({ notes: e.target.value })} placeholder="Pickup, delivery, anything the customer should see" />
                : <p className="whitespace-pre-wrap text-sm">{order.notes || "—"}</p>}
            </Field>
          </Panel>
        </div>
      </div>

      <Modal open={voidOpen} onClose={() => setVoidOpen(false)} title={`Void ${order.number}`} subtitle="It is kept, marked void. Reserved units go back to stock.">
        <Field label="Why">
          <Input autoFocus value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder="Customer cancelled" />
        </Field>
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setVoidOpen(false)}>Keep it</Action>
          <Action solid onClick={doVoid} disabled={!voidReason.trim() || busy === "void"}>Void order</Action>
        </div>
      </Modal>

      <Modal open={invOpen} onClose={() => setInvOpen(false)} title={`Invoice ${order.number}`}
        subtitle={`${customer?.name || "Customer"} · ${fmtMoney(order.total_cents)} · billed by ${company?.name || "your company"}`}>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Invoice date">
              <Input type="date" value={issuedOn} onChange={(e) => setIssuedOn(e.target.value || todayIso())} />
            </Field>
            <Field label={`Due (${order.terms})`}>
              <p className="flex h-10 items-center text-sm font-medium">{fmtDate(dueFromTerms(order.terms, issuedOn))}</p>
            </Field>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-[13px] text-muted-foreground">
            <li>Takes the next invoice number for {company?.name || "this company"}{company ? ` (${company.invoice_prefix}-…)` : ""}.</li>
            <li>The {lines.reduce((n, l) => n + l.quantity, 0).toLocaleString("en-US")} reserved units are marked sold.</li>
            <li>Customer and company details are copied onto the invoice as they are today.</li>
          </ul>
          {!(order.bill_to_address || customer?.billing_address) || !customer?.email ? (
            <div className="flex gap-2 rounded-md bg-amber-500/10 p-3 text-[13px] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{customer?.name || "This customer"} has no {[!(order.bill_to_address || customer?.billing_address) && "billing address", !customer?.email && "billing email"].filter(Boolean).join(" or ")} yet. The invoice will show without it.</span>
            </div>
          ) : null}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setInvOpen(false)}>Cancel</Action>
          <Action solid onClick={doInvoice} disabled={busy === "invoice"}>
            {busy === "invoice" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Create invoice
          </Action>
        </div>
      </Modal>

      <CustomerModal open={addCustomer} onClose={() => setAddCustomer(false)}
        onAdded={(c) => { setCustomers((prev) => [...prev, c].sort((a, b) => a.name.localeCompare(b.name))); setField({ customer_id: c.id, terms: c.terms }); setAddCustomer(false); }} />
    </PageShell>
  );
}
