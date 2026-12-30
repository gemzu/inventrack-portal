"use client";

/**
 * A customer's other addresses (plants, sites, docks). The billing address
 * above stays the main one; these are picked on an order for Bill To or Ship
 * To, and in Fix address on an invoice. Removing one archives it, so an
 * invoice that used it is never affected (invoices keep their own copy).
 */

import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useToast } from "@/components/Toast";
import { Action, Field, Input, Textarea } from "@/components/console/controls";
import { customerAddresses, why, type CustomerAddress } from "@/lib/sales";

type Draft = { id: string | null; label: string; name: string; address: string };
const EMPTY: Draft = { id: null, label: "", name: "", address: "" };

export default function SavedAddresses({ customerId, orgId }: { customerId: string; orgId: string }) {
  const { toast } = useToast();
  const [rows, setRows] = useState<CustomerAddress[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => setRows(await customerAddresses(customerId)), [customerId]);
  useEffect(() => {
    let live = true;
    customerAddresses(customerId).then((r) => { if (live) setRows(r); });
    return () => { live = false; };
  }, [customerId]);

  const save = async () => {
    if (!draft || !draft.label.trim() || !draft.address.trim()) return;
    setBusy(true);
    const values = { label: draft.label.trim(), name: draft.name.trim() || null, address: draft.address.trim() };
    const { error } = draft.id
      ? await supabase.from("customer_addresses").update(values).eq("id", draft.id)
      : await supabase.from("customer_addresses").insert({ ...values, org_id: orgId, customer_id: customerId });
    setBusy(false);
    if (error) { toast(why(error), "error"); return; }
    toast(draft.id ? "Address updated" : "Address added", "success");
    setDraft(null);
    load();
  };

  const remove = async (a: CustomerAddress) => {
    if (!confirm(`Remove "${a.label}" from this customer's addresses? Invoices that used it keep it.`)) return;
    const { error } = await supabase.from("customer_addresses").update({ archived: true }).eq("id", a.id);
    if (error) { toast(why(error), "error"); return; }
    toast("Address removed", "success");
    load();
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-[12px] text-muted-foreground">Other addresses</p>
        {!draft && (
          <button type="button" onClick={() => setDraft(EMPTY)} className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--brand-2)] hover:underline">
            <Plus className="h-3.5 w-3.5" /> Add address
          </button>
        )}
      </div>
      {rows.length === 0 && !draft ? (
        <p className="text-[13px] text-muted-foreground">None. Add sites or docks here to pick them on an order.</p>
      ) : null}
      <ul className="space-y-2">
        {rows.map((a) => (
          <li key={a.id} className="flex items-start justify-between gap-3 rounded-md border border-border p-3 text-[13px]">
            <div className="min-w-0">
              <p className="font-semibold">{a.label}</p>
              {a.name ? <p>{a.name}</p> : null}
              <p className="whitespace-pre-line text-muted-foreground">{a.address}</p>
            </div>
            <div className="flex shrink-0 gap-3 text-[12px]">
              <button type="button" className="text-[var(--brand-2)] hover:underline" onClick={() => setDraft({ id: a.id, label: a.label, name: a.name || "", address: a.address })}>Edit</button>
              <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => remove(a)}>Remove</button>
            </div>
          </li>
        ))}
      </ul>
      {draft && (
        <div className="space-y-3 rounded-md border border-border p-3">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Label"><Input autoFocus value={draft.label} maxLength={80} placeholder="Plant 2" onChange={(e) => setDraft({ ...draft, label: e.target.value })} /></Field>
            <Field label="Name on it (optional)"><Input value={draft.name} maxLength={200} placeholder="Receiving dock" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field>
          </div>
          <Field label="Address"><Textarea rows={3} maxLength={500} value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} /></Field>
          <div className="flex justify-end gap-2">
            <Action onClick={() => setDraft(null)}>Cancel</Action>
            <Action solid onClick={save} disabled={busy || !draft.label.trim() || !draft.address.trim()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} {draft.id ? "Save address" : "Add address"}
            </Action>
          </div>
        </div>
      )}
    </div>
  );
}
