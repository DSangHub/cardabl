import { createClient } from "@/lib/supabase/server";
import { getPayRateForCoordinates } from "@/lib/geolocation";

const configured = () => Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
const noCache = { "Cache-Control": "private, no-store" };
const reply = (value: object, status = 200) => Response.json(value, { status, headers: noCache });
const valid = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= max;
const rad = (n: number) => n * Math.PI / 180;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (!configured()) return reply({ error: "The jobs database is not configured for this deployment." }, 503);
  const db = await createClient();
  let latitude = Number(params.get("latitude") ?? NaN);
  let longitude = Number(params.get("longitude") ?? NaN);
  let radius = Number(params.get("radius") ?? 10);
  let categories: string[] = [];
  if (params.get("alerts") === "1") {
    const { data: { user } } = await db.auth.getUser();
    if (!user) return reply({ jobs: [] });
    const { data: profile, error } = await db.from("profiles")
      .select("role,latitude,longitude,radius_miles,categories,browser_alerts").eq("id", user.id).maybeSingle();
    if (error) return reply({ error: "Could not load alert settings." }, 503);
    if (!profile || profile.role !== "worker" || !profile.browser_alerts ||
      profile.latitude === null || profile.longitude === null) return reply({ jobs: [] });
    ({ latitude, longitude, radius_miles: radius, categories } = profile);
  }
  if (!valid(latitude, 90) || !valid(longitude, 180) || ![5, 10].includes(radius)) {
    return reply({ error: "Valid coordinates and a 5 or 10 mile radius are required." }, 400);
  }
  const jobs = [];
  const now = new Date().toISOString();
  const latitudeDelta = radius / 69;
  const wanted = new Set(categories.map(category => category.trim().toLowerCase()));
  for (let offset = 0; ; offset += 250) {
    const { data, error } = await db.from("jobs")
      .select("id,title,business_name,category,latitude,longitude,starts_at,duration_hours,hourly_rate_cents")
      .eq("status", "open").gte("starts_at", now)
      .gte("latitude", latitude - latitudeDelta).lte("latitude", latitude + latitudeDelta)
      .order("starts_at").order("id").range(offset, offset + 249);
    if (error || !data) return reply({ error: "Could not load nearby jobs." }, 503);
    for (const job of data) {
      if (wanted.size && !wanted.has(job.category.toLowerCase())) continue;
      const a = Math.sin(rad(job.latitude - latitude) / 2) ** 2 +
        Math.cos(rad(latitude)) * Math.cos(rad(job.latitude)) *
        Math.sin(rad(job.longitude - longitude) / 2) ** 2;
      const distance = 3958.76 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
      if (distance <= radius) jobs.push({
        id: job.id, title: job.title, business: job.business_name, category: job.category,
        distance: Math.round(distance * 10) / 10, startsAt: job.starts_at,
        duration: job.duration_hours, rate: job.hourly_rate_cents,
      });
    }
    if (data.length < 250 || jobs.length >= 100) break;
  }
  return reply({ jobs: jobs.slice(0, 100) });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const { title, durationHours, startsIn, latitude, longitude, category } = body ?? {};
  if (typeof title !== "string" || title.trim().length < 3 || title.length > 120 ||
    typeof category !== "string" || !["Retail", "Events", "Food service", "General"].includes(category) ||
    ![2, 3, 4, 5, 6, 8].includes(durationHours) || ![20, 45, 60].includes(startsIn) ||
    !valid(latitude, 90) || !valid(longitude, 180)) {
    return reply({ error: "Enter a valid title, category, schedule, and location." }, 400);
  }
  if (!configured()) return reply({ error: "The jobs database is not configured for this deployment." }, 503);
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return reply({ error: "Sign in and save a Business profile before posting." }, 401);
  const { data: profile, error: profileError } = await db.from("profiles")
    .select("role,display_name").eq("id", user.id).maybeSingle();
  if (profileError) return reply({ error: "Could not load your business profile." }, 503);
  if (profile?.role !== "business" || !profile.display_name?.trim()) {
    return reply({ error: "Save a Business profile with a business name before posting." }, 403);
  }
  const rate = await getPayRateForCoordinates(latitude, longitude).catch(() => null);
  if (!rate) return reply({ error: "Could not determine the shift location and pay rate." }, 422);
  const { data: job, error } = await db.from("jobs").insert({
    business_id: user.id, business_name: profile.display_name.trim(), title: title.trim(),
    category, latitude, longitude, status: "open",
    starts_at: new Date(Date.now() + startsIn * 60_000).toISOString(),
    duration_hours: durationHours, hourly_rate_cents: rate.listedRateCents,
    state_code: rate.stateCode, income_rank: rate.rank,
  }).select("id").single();
  if (error || !job?.id) return reply({ error: "The shift could not be saved. Please try again." }, 503);
  return reply({ job }, 201);
}
