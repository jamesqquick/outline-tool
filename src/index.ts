const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

interface Env {
  IMAGES: ImagesBinding;
  ASSETS: Fetcher;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // GET /ping — health check so we can confirm the Worker is reachable
    if (request.method === "GET" && url.pathname === "/ping") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // POST /segment — accepts an image upload, returns a transparent-background PNG
    if (request.method === "POST" && url.pathname === "/segment") {
      return handleSegment(request, env);
    }

    // All other requests fall through to static assets (index.html etc.)
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

async function handleSegment(request: Request, env: Env): Promise<Response> {
  // Must be multipart form data
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return jsonError(400, "Expected multipart/form-data");
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonError(400, "Could not parse form data");
  }

  const entry = formData.get("image");
  // Workers FormData returns string | File; a file upload comes through as a Blob-like object.
  // We cast through unknown to avoid the type narrowing restriction.
  if (entry === null || typeof entry === "string") {
    return jsonError(400, "Missing 'image' field — must be a file upload");
  }
  const file = entry as unknown as File;

  // Validate MIME type
  const allowedTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  if (!allowedTypes.includes(file.type)) {
    return jsonError(415, `Unsupported image type: ${file.type}. Accepted: jpeg, png, webp, gif`);
  }

  // Enforce 10 MB limit
  if (file.size > MAX_BYTES) {
    return jsonError(413, `Image too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Max is 10 MB`);
  }

  // Run the segmentation via the Images binding.
  // segment: "foreground" strips the background to transparent pixels (BiRefNet via Workers AI).
  let segmented: Response;
  try {
    const imageStream = file.stream() as ReadableStream<Uint8Array>;
    console.log("[segment] calling IMAGES binding, file size:", file.size, "type:", file.type);
    const result = await env.IMAGES
      .input(imageStream)
      .transform({ segment: "foreground" })
      .output({ format: "image/png" });
    segmented = result.response();
    console.log("[segment] IMAGES binding response status:", segmented.status, "content-type:", segmented.headers.get("content-type"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[segment] IMAGES binding threw:", message);
    return jsonError(502, `Images binding error: ${message}`);
  }

  if (!segmented.ok) {
    const text = await segmented.text();
    console.error("[segment] segmentation failed:", segmented.status, text);
    return jsonError(502, `Segmentation failed (${segmented.status}): ${text}`);
  }

  // Forward the PNG back to the browser
  return new Response(segmented.body, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="cutout.png"`,
    },
  });
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
