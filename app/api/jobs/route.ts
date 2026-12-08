export async function GET() {
  return Response.json({ jobs: [], mode: "prototype" });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const { title, durationHours, jobId } = body as { title?: string; durationHours?: number; jobId?: string };
  if (!title || !durationHours) {
    return Response.json({ error: "Title and duration are required." }, { status: 400 });
  }
  return Response.json(
    {
      mode: "prototype",
      job: { id: jobId || crypto.randomUUID(), title, durationHours, status: "posted_free" },
    },
    { status: 201 },
  );
}
