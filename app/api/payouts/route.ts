import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

const WHOP_BASE = "https://api.whop.com/api/v1";

async function whopFetch(path: string, init: RequestInit = {}) {
  const key = process.env.WHOP_API_KEY;
  if (!key) throw new Error("WHOP_API_KEY is not set");
  const res = await fetch(`${WHOP_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || body?.error || res.statusText;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return body;
}

let cachedCompanyId: string | null = null;

async function getCompanyId() {
  if (process.env.WHOP_COMPANY_ID) return process.env.WHOP_COMPANY_ID;
  if (cachedCompanyId) return cachedCompanyId;
  const me = await whopFetch("/accounts/me");
  cachedCompanyId = me.id;
  return cachedCompanyId;
}

async function ensureWorkerWhopAccount(workerId: string, email: string, displayName: string | null) {
  const admin = createAdminClient();
  const { data: existing } = await admin.from("profiles").select("whop_account_id").eq("id", workerId).maybeSingle();
  if (existing?.whop_account_id) return existing.whop_account_id;

  // Idempotent on email + external_id
  const account = await whopFetch("/accounts", {
    method: "POST",
    body: JSON.stringify({
      email,
      title: displayName || `Cardabl worker ${workerId.slice(0, 8)}`,
      external_id: workerId,
      metadata: { cardabl_worker_id: workerId },
    }),
  });

  const whopId = account.id;
  await admin.from("profiles").update({ whop_account_id: whopId }).eq("id", workerId);
  return whopId;
}

async function transferToWorker(originId: string, destinationId: string, amountDollars: number, jobId: string) {
  return whopFetch("/transfers", {
    method: "POST",
    headers: { "Idempotency-Key": `cardabl-job-${jobId}` },
    body: JSON.stringify({
      type: "balance",
      amount: amountDollars,
      currency: "usd",
      origin_id: originId,
      destination_id: destinationId,
      notes: `Cardabl shift payout for job ${jobId}`,
      metadata: { job_id: jobId },
      idempotence_key: `cardabl-job-${jobId}`,
    }),
  });
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const { data, error } = await supabase.from("payouts").select("id, job_id, amount_cents, currency, payment_method, status, provider_reference, provider_status, failure_message, paid_at, created_at").order("created_at", { ascending: false });
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ payouts: data });
}

export async function POST(request: Request) {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return Response.json({ error: "The payout bridge is not configured yet." }, { status: 503 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const { jobId } = await request.json() as { jobId?: string };
  if (!jobId) return Response.json({ error: "A completed job is required." }, { status: 400 });

  const { data: job, error: jobError } = await supabase.from("jobs").select("id, business_id, claimed_by, duration_hours, hourly_rate_cents, worker_payout_cents, status").eq("id", jobId).eq("business_id", user.id).maybeSingle();
  if (jobError || !job || job.status !== "completed" || !job.claimed_by) return Response.json({ error: "Only a completed, claimed job can be paid." }, { status: 400 });

  const admin = createAdminClient();
  const { data: worker } = await admin.from("profiles").select("payout_method, venmo_recipient, zelle_recipient, cash_app_cashtag, cash_app_card_last4, email, display_name, whop_account_id").eq("id", job.claimed_by).maybeSingle();
  if (!worker || !["venmo", "zelle", "cash_app"].includes(worker.payout_method)) return Response.json({ error: "This worker must choose Venmo, Zelle, or Cash App first." }, { status: 409 });
  if (worker.payout_method === "venmo" && !worker.venmo_recipient) return Response.json({ error: "The worker's Venmo destination is incomplete." }, { status: 409 });
  if (worker.payout_method === "zelle" && !worker.zelle_recipient) return Response.json({ error: "The worker's Zelle destination is incomplete." }, { status: 409 });
  if (worker.payout_method === "cash_app" && !worker.cash_app_cashtag) return Response.json({ error: "The worker's Cash App $Cashtag is incomplete." }, { status: 409 });

  const amountCents = job.duration_hours * (job.worker_payout_cents ?? job.hourly_rate_cents - 100);
  const useWhop = worker.payout_method === "cash_app" && !!process.env.WHOP_API_KEY;

  let provider = worker.payout_method === "venmo" ? "paypal_venmo" : worker.payout_method === "zelle" ? "zelle_manual" : "cash_app_oct";
  let status = worker.payout_method === "zelle" ? "manual_confirmation_required" : "ready";
  let providerReference: string | null = null;
  let providerStatus: string | null = null;
  let failureMessage: string | null = null;
  let paidAt: string | null = null;

  if (useWhop) {
    try {
      const companyId = await getCompanyId();
      if (!companyId) throw new Error("Could not resolve Whop company id");
      const email = worker.email;
      if (!email) throw new Error("Worker email is required to create a Whop subaccount");
      const destId = await ensureWorkerWhopAccount(job.claimed_by, email, worker.display_name);
      const transfer = await transferToWorker(companyId, destId, amountCents / 100, job.id);
      provider = "whop_balance";
      providerReference = transfer.id;
      providerStatus = transfer.status || "processing";
      status = transfer.status === "succeeded" ? "paid" : "processing";
      if (status === "paid") paidAt = new Date().toISOString();
    } catch (err) {
      provider = "whop_balance";
      status = "failed";
      failureMessage = err instanceof Error ? err.message : String(err);
    }
  }

  const record = {
    job_id: job.id,
    business_id: user.id,
    worker_id: job.claimed_by,
    amount_cents: amountCents,
    payment_method: worker.payout_method,
    provider,
    status,
    provider_reference: providerReference,
    provider_status: providerStatus,
    failure_message: failureMessage,
    paid_at: paidAt,
  };
  const { data, error } = await admin.from("payouts").insert(record).select().single();
  if (error?.code === "23505") return Response.json({ error: "A payout already exists for this job." }, { status: 409 });
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ payout: data }, { status: 201 });
}
