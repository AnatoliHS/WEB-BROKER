// Limits shared with the maxlength attributes on the form in src/index.html
const LIMITS = { name: 100, email: 254, message: 5000, body: 20000 };

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });

// Escape text before it is placed in the HTML email
const escapeHtml = (str) =>
  str.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Single-line fields: remove control characters (incl. CR/LF) so they cannot break email headers
const cleanLine = (v) => String(v).replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
// Multi-line field: keep line breaks and tabs, drop other control characters
const cleanText = (v) => String(v).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();

export async function onRequestPost({ request, env }) {
  try {
    // 0. Only accept reasonably sized JSON bodies
    if (!(request.headers.get("Content-Type") || "").includes("application/json")) {
      return json({ error: "Unsupported request" }, 415);
    }
    const raw = await request.text();
    if (raw.length > LIMITS.body) {
      return json({ error: "Message is too long" }, 413);
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
    if (!data || typeof data !== "object") {
      return json({ error: "Invalid request" }, 400);
    }

    const turnstileToken = data["cf-turnstile-response"];
    // Every field must be a string (rejects arrays/objects sent to bypass checks)
    if ([data.name, data.email, data.message, turnstileToken].some((v) => v !== undefined && typeof v !== "string")) {
      return json({ error: "Invalid request" }, 400);
    }

    const name = cleanLine(data.name || "");
    const email = cleanLine(data.email || "").toLowerCase();
    const message = cleanText(data.message || "");

    if (!name || !email || !message) {
      return json({ error: "Missing required fields" }, 400);
    }

    if (name.length > LIMITS.name || email.length > LIMITS.email || message.length > LIMITS.message) {
      return json({ error: "One of the fields is too long" }, 400);
    }

    // 1. Email format validation
    const emailRegex = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[a-z]{2,}$/i;
    if (!emailRegex.test(email)) {
      return new Response(JSON.stringify({ error: "Invalid email format" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }

    // 2. Email domain validation (check for MX records)
    const domain = email.split('@')[1];
    try {
      const dnsResponse = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, {
        headers: {
          'Accept': 'application/dns-json'
        }
      });

      if (dnsResponse.ok) {
        const dnsData = await dnsResponse.json();
        if (!dnsData.Answer || dnsData.Answer.length === 0) {
          return new Response(JSON.stringify({ error: "Invalid email domain. The domain does not accept emails." }), {
            status: 400,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
    } catch (e) {
      console.error("DNS check failed", e);
      // Proceed if DNS DoH fails to avoid blocking legitimate users due to third-party outage
    }

    // 3. Cloudflare Turnstile Verification
    const turnstileSecret = env.TURNSTILE_SECRET_KEY;
    if (!turnstileSecret) {
      return new Response(JSON.stringify({ error: "Server configuration error: missing Turnstile secret" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (!turnstileToken) {
      return new Response(JSON.stringify({ error: "Please complete the anti-spam challenge" }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }

    const turnstileFormData = new FormData();
    turnstileFormData.append('secret', turnstileSecret);
    turnstileFormData.append('response', turnstileToken);
    
    // Optional: add remoteip for stronger verification
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) {
      turnstileFormData.append('remoteip', ip);
    }

    const turnstileResult = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: turnstileFormData
    });

    const turnstileOutcome = await turnstileResult.json();
    if (!turnstileOutcome.success) {
      return new Response(JSON.stringify({ error: "Anti-spam verification failed. Please try again." }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }

    // 4. Send Email via Resend
    const resendApiKey = env.RESEND_API_KEY;
    if (!resendApiKey) {
      return new Response(JSON.stringify({ error: "Server configuration error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Send from the broker's address on the Resend-verified cbryant.ca domain (overridable via env)
    const fromEmail = env.RESEND_FROM_EMAIL || "cabryant@cbryant.ca";
    // Default to the broker's email (where messages should be sent)
    const toEmail = env.RESEND_TO_EMAIL || "cabryant@cbryant.ca";

    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${resendApiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: `Contact Form <${fromEmail}>`,
        to: [toEmail],
        reply_to: email,
        subject: `New Contact Form Submission from ${name}`,
        html: `
          <h3>New Message from your Website</h3>
          <p><strong>Name:</strong> ${escapeHtml(name)}</p>
          <p><strong>Email:</strong> ${escapeHtml(email)}</p>
          <p><strong>Message:</strong></p>
          <p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>
        `,
        text: `New Message from your Website\n\nName: ${name}\nEmail: ${email}\n\nMessage:\n${message}`
      })
    });

    if (!emailResponse.ok) {
      const errorText = await emailResponse.text();
      console.error("Resend API Error:", errorText);
      return new Response(JSON.stringify({ error: "Failed to send email" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    return new Response(JSON.stringify({ success: true, message: "Email sent successfully" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });

  } catch (error) {
    console.error("Function error:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}
