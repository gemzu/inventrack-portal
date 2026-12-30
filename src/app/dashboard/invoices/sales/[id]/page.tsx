"use client";

/**
 * One sales invoice. The sheet on the left is the document as the customer
 * gets it (the PDF is drawn from the same data); the panel on the right is
 * what the person here needs: how much, when, and what to do next.
 *
 * Every change goes through a server function (paid, not paid, void, fix
 * address); the page never writes the invoice itself. A wrong name, email or
 * address is fixed in place (same number, amounts untouched, each change kept
 * with who and when). Wrong items or prices are Void plus a new invoice.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowUpRight, BellRing, Download, Loader2, Mail, MapPin, Printer } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useToast } from "@/components/Toast";
import SalesGuard from "@/components/SalesGuard";
import PageShell from "@/components/page-shell";
import { Panel, CrateSkeleton } from "@/components/console/surfaces";
import { Action, Field, Input, Modal, Select, Textarea } from "@/components/console/controls";
import InvoiceSheet from "@/components/sales/InvoiceSheet";
import {
  ADDRESS_FIELD_LABEL, customerAddresses, fixInvoiceAddress, fmtDate, fmtMoney, invoiceState, markInvoicePaid, markInvoiceUnpaid,
  PAY_METHOD_LABEL, todayIso, voidInvoice, why,
  type AddressFields, type CustomerAddress, type InvoiceChange, type PayMethod, type SalesInvoice, type SalesInvoiceLine,
} from "@/lib/sales";

export default function SalesInvoicePage() {
  return (
    <SalesGuard>
      <InvoiceView />
    </SalesGuard>
  );
}

function InvoiceView() {
  const { id } = useParams<{ id: string }>();
  const { toast } = useToast();
  const [inv, setInv] = useState<SalesInvoice | null>(null);
  const [lines, setLines] = useState<SalesInvoiceLine[]>([]);
  const [orderNumber, setOrderNumber] = useState<string | null>(null);
  const [extra, setExtra] = useState(false);   // the company's "Date and Activity columns" setting; off by default
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [pay, setPay] = useState<{ on: string; method: PayMethod | ""; ref: string }>({ on: todayIso(), method: "", ref: "" });
  const [voidReason, setVoidReason] = useState("");
  const [mailOpen, setMailOpen] = useState(false);
  const [remind, setRemind] = useState(false);   // the email modal sends a payment reminder instead of the invoice
  const [note, setNote] = useState("");
  const [copyMe, setCopyMe] = useState(true);
  const [sent, setSent] = useState<{ to_email: string; created_at: string; kind?: string }[]>([]);
  const [changes, setChanges] = useState<InvoiceChange[]>([]);
  const [fixOpen, setFixOpen] = useState(false);
  const [fix, setFix] = useState<Required<AddressFields>>({ bill_to_name: "", bill_to_contact: "", bill_to_address: "", bill_to_email: "", ship_to_name: "", ship_to_address: "" });
  const [fixReason, setFixReason] = useState("");
  const [saved, setSaved] = useState<CustomerAddress[]>([]);

  const load = useCallback(async () => {
    if (!id) return;
    const [i, l, m, ch] = await Promise.all([
      supabase.from("sales_invoices").select("*").eq("id", id).maybeSingle(),
      supabase.from("sales_invoice_lines").select("*").eq("invoice_id", id).order("sort"),
      supabase.from("sales_invoice_emails").select("to_email, created_at, kind").eq("invoice_id", id).order("created_at", { ascending: false }),
      supabase.from("sales_invoice_changes").select("id, field, before_value, after_value, reason, changed_by_email, changed_at").eq("invoice_id", id).order("changed_at", { ascending: false }),
    ]);
    setSent((m.data || []) as { to_email: string; created_at: string }[]);
    setChanges(ch.error ? [] : (ch.data || []) as InvoiceChange[]);
    const row = i.data as SalesInvoice | null;
    setInv(row);
    setLines(((l.data || []) as SalesInvoiceLine[]).map((x) => ({
      ...x, quantity: Number(x.quantity), unit_price_cents: Number(x.unit_price_cents), line_cents: Number(x.line_cents),
    })));
    if (row) {
      const { data: o } = await supabase.from("sales_orders").select("number").eq("id", row.order_id).maybeSingle();
      setOrderNumber(o?.number || null);
      /* "*" so a database without the setting's column yet simply has no value (off), instead of failing the page. */
      const { data: c } = await supabase.from("billing_companies").select("*").eq("id", row.billing_company_id).maybeSingle();
      setExtra((c as { show_date_activity?: boolean | null } | null)?.show_date_activity === true);
    }
    setLoading(false);
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const makePdf = async () => {
    if (!inv) return null;
    const { invoicePdf } = await import("@/components/sales/InvoicePdf");
    return invoicePdf(inv, lines, orderNumber, extra);
  };

  const download = async () => {
    setBusy("pdf");
    try {
      const blob = await makePdf();
      if (!blob || !inv) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${inv.number} ${inv.bill_to_name}.pdf`.replace(/[\\/:*?"<>|]+/g, "-");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      toast(`PDF not made: ${why(e)}`, "error");
    } finally { setBusy(null); }
  };

  /* Emailed by the server (send-invoice-email): the PDF made here goes along
     as the attachment, and the server sends it only to the billing email the
     invoice carries. */
  const sendEmail = async () => {
    if (!inv) return;
    setBusy("mail");
    try {
      const blob = await makePdf();
      if (!blob) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
      const { data, error } = await supabase.functions.invoke("send-invoice-email", {
        body: { invoiceId: inv.id, note: note.trim(), copyMe, pdfBase64: btoa(bin), reminder: remind },
      });
      if (error) {
        let msg = error.message || "The email did not send";
        try { const b = await (error as { context?: Response }).context?.json(); if (b?.error) msg = b.error; } catch { /* keep generic */ }
        throw new Error(msg);
      }
      toast(`${remind ? "Reminder sent" : "Emailed"} to ${data?.to || inv.bill_to_email}`, "success");
      setMailOpen(false);
      setNote("");
      await load();
    } catch (e) {
      toast(`Not sent: ${why(e)}`, "error");
    } finally { setBusy(null); }
  };

  /* Opened in its own tab, where the browser's PDF viewer prints it exactly. */
  const openToPrint = async () => {
    const tab = window.open("", "_blank");
    setBusy("print");
    try {
      const blob = await makePdf();
      if (!blob) { tab?.close(); return; }
      const url = URL.createObjectURL(blob);
      if (tab) tab.location.href = url; else window.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    } catch (e) {
      tab?.close();
      toast(`PDF not made: ${why(e)}`, "error");
    } finally { setBusy(null); }
  };

  const doPay = async () => {
    if (!inv || !pay.method) return;
    setBusy("pay");
    try {
      await markInvoicePaid(inv.id, pay.on, pay.method, pay.ref);
      toast(`${inv.number} marked paid`, "success");
      setPayOpen(false);
      await load();
    } catch (e) { toast(why(e), "error"); } finally { setBusy(null); }
  };

  const doUnpay = async () => {
    if (!inv || !confirm(`Remove the payment recorded on ${inv.number}? It goes back to unpaid.`)) return;
    setBusy("unpay");
    try {
      await markInvoiceUnpaid(inv.id);
      toast("Payment removed", "success");
      await load();
    } catch (e) { toast(why(e), "error"); } finally { setBusy(null); }
  };

  const openFix = async () => {
    if (!inv) return;
    setFix({
      bill_to_name: inv.bill_to_name || "", bill_to_contact: inv.bill_to_contact || "", bill_to_address: inv.bill_to_address || "",
      bill_to_email: inv.bill_to_email || "", ship_to_name: inv.ship_to_name || "", ship_to_address: inv.ship_to_address || "",
    });
    setFixReason("");
    setFixOpen(true);
    setSaved(await customerAddresses(inv.customer_id));
  };

  /* Only the fields that really changed are sent, so the history lists exactly those. */
  const fixChanged = inv ? (Object.keys(fix) as (keyof AddressFields)[]).filter((k) => fix[k].trim() !== ((inv[k] as string | null) || "").trim()) : [];

  const doFix = async () => {
    if (!inv || !fixChanged.length) return;
    setBusy("fix");
    try {
      const fields: AddressFields = {};
      for (const k of fixChanged) fields[k] = fix[k];
      await fixInvoiceAddress(inv.id, fields, fixReason.trim());
      toast(`${inv.number} corrected. Same number; download or email it again to send the new copy`, "success");
      setFixOpen(false);
      await load();
    } catch (e) {
      const m = why(e);
      toast(/could not find the function|schema cache/i.test(m) ? "Fixing an address is not switched on yet." : m, "error");
    } finally { setBusy(null); }
  };

  const doVoid = async () => {
    if (!inv || !voidReason.trim()) return;
    setBusy("void");
    try {
      await voidInvoice(inv.id, voidReason.trim());
      toast(`${inv.number} voided - the units are reserved for the order again`, "success");
      setVoidOpen(false);
      await load();
    } catch (e) { toast(why(e), "error"); } finally { setBusy(null); }
  };

  if (loading) {
    return (
      <PageShell title="Invoice" subtitle="Opening it.">
        <div className="grid gap-5 xl:grid-cols-[1fr_20rem]">
          <CrateSkeleton className="h-[34rem] w-full" />
          <CrateSkeleton className="h-64 w-full" delay={0.08} />
        </div>
      </PageShell>
    );
  }
  if (!inv) {
    return (
      <PageShell title="Invoice" subtitle="Not found, or not yours to see.">
        <Link href="/dashboard/invoices/sales" className="text-sm text-[var(--brand-2)] hover:underline">Back to sales invoices</Link>
      </PageShell>
    );
  }

  const st = invoiceState(inv);
  const issued = inv.status === "issued";

  return (
    <PageShell
      title="Invoice"
      subtitle={
        <span className="flex flex-wrap items-center gap-2">
          <Link href="/dashboard/invoices/sales" className="hover:underline">Sales invoices</Link>
          <span aria-hidden>/</span>
          <span className="mono font-semibold text-foreground">{inv.number}</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.tone}`}>{st.label}</span>
        </span>
      }
      actions={
        <div className="flex flex-wrap gap-2">
          <Action onClick={openToPrint} disabled={!!busy} aria-label="Open the PDF to print">
            {busy === "print" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Printer className="h-3.5 w-3.5" />} Print
          </Action>
          {inv.status === "issued" && (
            <Action onClick={() => { setRemind(true); setMailOpen(true); }} disabled={!!busy} aria-label="Email the customer a payment reminder">
              <BellRing className="h-3.5 w-3.5" /> Remind
            </Action>
          )}
          {inv.status !== "void" && (
            <Action onClick={() => { setRemind(false); setMailOpen(true); }} disabled={!!busy} aria-label="Email the invoice to the customer">
              <Mail className="h-3.5 w-3.5" /> Email
            </Action>
          )}
          <Action solid={!issued} onClick={download} disabled={!!busy}>
            {busy === "pdf" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} Download PDF
          </Action>
          {issued && (
            <Action solid onClick={() => { setPay({ on: todayIso(), method: "", ref: "" }); setPayOpen(true); }} disabled={!!busy}>
              Mark paid
            </Action>
          )}
        </div>
      }
    >
      <div className="grid items-start gap-5 xl:grid-cols-[1fr_20rem]">
        <InvoiceSheet inv={inv} lines={lines} orderNumber={orderNumber} extra={extra} />

        <div className="space-y-4 xl:sticky xl:top-20">
          <Panel className="p-5">
            <p className="text-[12px] text-muted-foreground">{inv.status === "issued" ? "Amount due" : "Total"}</p>
            <p className="font-display mt-1 text-3xl font-bold tracking-[-0.03em] tabular-nums">{fmtMoney(inv.total_cents)}</p>
            <dl className="mt-4 space-y-2 border-t border-border pt-4 text-[13px]">
              <Row k="Issued" v={fmtDate(inv.issued_on)} />
              <Row k="Due" v={`${fmtDate(inv.due_on)} · ${inv.terms}`} />
              {inv.status === "paid" && (
                <>
                  <Row k="Paid" v={fmtDate(inv.paid_on)} />
                  <Row k="Method" v={inv.paid_method ? PAY_METHOD_LABEL[inv.paid_method] : "—"} />
                  {inv.paid_reference ? <Row k="Reference" v={inv.paid_reference} mono /> : null}
                </>
              )}
              {inv.status === "void" && <Row k="Voided" v={inv.void_reason || "—"} />}
            </dl>
          </Panel>

          {st.key === "overdue" && (
            <p role="status" className="rounded-md bg-destructive/10 p-3 text-[13px] text-destructive">
              {st.label}. {inv.bill_to_email ? <>Billing email: <a className="underline" href={`mailto:${inv.bill_to_email}?subject=${encodeURIComponent(`Invoice ${inv.number}`)}`}>{inv.bill_to_email}</a></> : "No billing email on file for this customer."}
              {inv.bill_to_email ? (() => {
                const last = sent.find((m) => m.kind === "reminder");
                return <> {last ? `Last reminder ${new Date(last.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}. ` : ""}<button type="button" className="font-semibold underline" onClick={() => { setRemind(true); setMailOpen(true); }}>Send a payment reminder</button></>;
              })() : null}
            </p>
          )}

          {sent.length > 0 && (
            <Panel className="p-5 text-[13px]">
              <p className="mb-2 text-[12px] text-muted-foreground">Emailed</p>
              <ul className="space-y-1.5">
                {sent.slice(0, 5).map((m, k) => (
                  <li key={k} className="flex justify-between gap-3">
                    <span className="min-w-0 truncate">{m.kind === "reminder" ? <span className="mr-1.5 text-muted-foreground">Reminder ·</span> : null}{m.to_email}</span>
                    <span className="shrink-0 text-muted-foreground">{new Date(m.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel className="p-5 text-[13px]">
            <dl className="space-y-2">
              <Row k="Customer" v={inv.bill_to_name} />
              <Row k="Billed by" v={inv.from_name} />
              {inv.customer_po ? <Row k="Customer PO" v={inv.customer_po} mono /> : null}
            </dl>
            <Link href={`/dashboard/orders/sales/${inv.order_id}`}
              className="mt-4 inline-flex items-center gap-1 text-[13px] font-medium text-[var(--brand-2)] hover:underline">
              Sales order {orderNumber || ""} <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          </Panel>

          {changes.length > 0 && (
            <Panel className="p-5 text-[13px]">
              <p className="mb-2 text-[12px] text-muted-foreground">Corrected after issue</p>
              <ul className="space-y-2.5">
                {changes.slice(0, 8).map((c) => (
                  <li key={c.id}>
                    <p className="font-medium">{ADDRESS_FIELD_LABEL[c.field] || c.field}</p>
                    <p className="text-muted-foreground"><span className="line-through">{(c.before_value || "empty").replace(/\n/g, ", ")}</span> to {(c.after_value || "empty").replace(/\n/g, ", ")}</p>
                    <p className="text-[12px] text-muted-foreground">
                      {c.changed_by_email || "Someone"}, {new Date(c.changed_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}{c.reason ? `. ${c.reason}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {inv.status !== "void" && (
            <div className="flex flex-wrap gap-2 border-t border-border pt-4">
              <Action onClick={openFix} disabled={!!busy} aria-label="Correct the names, email or addresses on this invoice">
                <MapPin className="h-3.5 w-3.5" /> Fix address
              </Action>
              {inv.status === "paid" && (
                <Action onClick={doUnpay} disabled={!!busy}>Remove payment</Action>
              )}
              <button onClick={() => { setVoidReason(""); setVoidOpen(true); }} disabled={!!busy}
                className="rounded-md border border-destructive/40 px-3 py-2 text-[13px] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50">
                Void invoice
              </button>
            </div>
          )}
          {inv.status === "void" && (
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              Kept for the record. The order is back to Sent with its units reserved: invoice it again for a new number, or void the order to release the units.
            </p>
          )}
        </div>
      </div>

      <Modal open={mailOpen} onClose={() => setMailOpen(false)} title={remind ? `Payment reminder for ${inv.number}` : `Email ${inv.number}`}
        subtitle={inv.bill_to_email ? `To ${inv.bill_to_email}, with the PDF attached${remind ? `. It says ${fmtMoney(inv.total_cents)} is ${st.key === "overdue" ? "overdue" : "due"} and asks them to ignore it if already paid` : ""}` : "No billing email on this invoice"}>
        {inv.bill_to_email ? (
          <div className="space-y-4">
            <ul className="list-disc space-y-1 pl-5 text-[13px] text-muted-foreground">
              <li>Sent from {inv.from_name}; replies go to {inv.from_email || "support@invems.com"}.</li>
              <li>It always goes to the billing email on the invoice. To use another address, use Fix address first, or Download PDF.</li>
              {remind ? <li>One reminder per invoice a day.</li> : null}
              {sent.length > 0 ? <li>Already emailed {sent.length} time{sent.length === 1 ? "" : "s"}; the last went to {sent[0].to_email}.</li> : null}
            </ul>
            <Field label="A line for the customer (optional)">
              <Textarea rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder={remind ? "Could you let us know when payment is on the way?" : "Thanks for the order. Pickup is ready Friday."} />
            </Field>
            <label className="flex cursor-pointer select-none items-center gap-2 text-[13px]">
              <input type="checkbox" checked={copyMe} onChange={(e) => setCopyMe(e.target.checked)} className="h-3.5 w-3.5 cursor-pointer accent-[var(--brand-2)]" />
              Send me a copy
            </label>
          </div>
        ) : (
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            This invoice has no billing email. Add one with Fix address, or send the PDF yourself with Download PDF.
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setMailOpen(false)}>Cancel</Action>
          {inv.bill_to_email ? (
            <Action solid onClick={sendEmail} disabled={busy === "mail"}>
              {busy === "mail" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Mail className="h-3.5 w-3.5" />} {remind ? "Send reminder" : "Send email"}
            </Action>
          ) : null}
        </div>
      </Modal>

      <Modal open={payOpen} onClose={() => setPayOpen(false)} title={`Mark ${inv.number} paid`} subtitle={`${fmtMoney(inv.total_cents)} from ${inv.bill_to_name}`}>
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Payment arrived">
              <Input type="date" value={pay.on} max={todayIso()} onChange={(e) => setPay({ ...pay, on: e.target.value })} />
            </Field>
            <Field label="How">
              <Select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as PayMethod })} aria-label="Payment method">
                <option value="">Choose</option>
                {(Object.keys(PAY_METHOD_LABEL) as PayMethod[]).map((m) => <option key={m} value={m}>{PAY_METHOD_LABEL[m]}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="Reference (optional)" hint="Check number, wire or ACH trace - whatever finds it in the bank later.">
            <Input value={pay.ref} maxLength={200} onChange={(e) => setPay({ ...pay, ref: e.target.value })} />
          </Field>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setPayOpen(false)}>Cancel</Action>
          <Action solid onClick={doPay} disabled={!pay.method || !pay.on || busy === "pay"}>
            {busy === "pay" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Mark paid
          </Action>
        </div>
      </Modal>

      <Modal open={fixOpen} onClose={() => setFixOpen(false)} title={`Fix address on ${inv.number}`}
        subtitle="Same number. Amounts and items stay as they are.">
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Bill To name"><Input value={fix.bill_to_name} maxLength={200} onChange={(e) => setFix({ ...fix, bill_to_name: e.target.value })} /></Field>
            <Field label="Contact (Attn)"><Input value={fix.bill_to_contact} maxLength={200} onChange={(e) => setFix({ ...fix, bill_to_contact: e.target.value })} /></Field>
          </div>
          <Field label="Bill To address" hint={saved.length ? undefined : "Saved addresses for this customer show here once added on the customer page."}>
            {saved.length > 0 && (
              <Select value="" aria-label="Use a saved address for Bill To" className="mb-2"
                onChange={(e) => { const a = saved.find((x) => x.id === e.target.value); if (a) setFix({ ...fix, bill_to_address: a.address }); }}>
                <option value="">Use a saved address</option>
                {saved.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </Select>
            )}
            <Textarea rows={3} maxLength={500} value={fix.bill_to_address} onChange={(e) => setFix({ ...fix, bill_to_address: e.target.value })} />
          </Field>
          <Field label="Billing email"><Input type="email" value={fix.bill_to_email} maxLength={200} onChange={(e) => setFix({ ...fix, bill_to_email: e.target.value })} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Ship To name" hint="Leave both Ship To boxes empty for Same as Bill To.">
              <Input value={fix.ship_to_name} maxLength={200} onChange={(e) => setFix({ ...fix, ship_to_name: e.target.value })} />
            </Field>
            <Field label="Ship To address">
              {saved.length > 0 && (
                <Select value="" aria-label="Use a saved address for Ship To" className="mb-2"
                  onChange={(e) => { const a = saved.find((x) => x.id === e.target.value); if (a) setFix({ ...fix, ship_to_name: a.name || fix.ship_to_name, ship_to_address: a.address }); }}>
                  <option value="">Use a saved address</option>
                  {saved.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                </Select>
              )}
              <Textarea rows={3} maxLength={500} value={fix.ship_to_address} onChange={(e) => setFix({ ...fix, ship_to_address: e.target.value })} />
            </Field>
          </div>
          <Field label="Why (optional)"><Input value={fixReason} maxLength={300} onChange={(e) => setFixReason(e.target.value)} placeholder="Wrong street number" /></Field>
          <p className="text-[13px] text-muted-foreground">
            Each change is kept with your name and the time, and the invoice shows the date it was corrected.
            {sent.length > 0 ? " The customer already has the old copy: email it again to send the new one." : ""}
          </p>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setFixOpen(false)}>Cancel</Action>
          <Action solid onClick={doFix} disabled={!fixChanged.length || !fix.bill_to_name.trim() || busy === "fix"}>
            {busy === "fix" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} {fixChanged.length ? `Save ${fixChanged.length} change${fixChanged.length === 1 ? "" : "s"}` : "No changes yet"}
          </Action>
        </div>
      </Modal>

      <Modal open={voidOpen} onClose={() => setVoidOpen(false)} title={`Void ${inv.number}`}
        subtitle="It is kept, marked void, and its number is never reused.">
        <ul className="mb-4 list-disc space-y-1 pl-5 text-[13px] text-muted-foreground">
          <li>The units go back to reserved for order {orderNumber}.</li>
          <li>The order goes back to Sent, ready for a corrected invoice.</li>
          {inv.status === "paid" ? <li>The payment stays on record with the void invoice.</li> : null}
        </ul>
        <Field label="Why">
          <Input autoFocus value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder="Wrong quantity" />
        </Field>
        <div className="mt-5 flex justify-end gap-2">
          <Action onClick={() => setVoidOpen(false)}>Keep it</Action>
          <button onClick={doVoid} disabled={!voidReason.trim() || busy === "void"}
            className="inline-flex items-center gap-2 rounded-md bg-destructive px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {busy === "void" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Void invoice
          </button>
        </div>
      </Modal>
    </PageShell>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className={`text-right ${mono ? "mono" : ""}`}>{v}</dd>
    </div>
  );
}
