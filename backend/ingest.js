// ingest.js — turn a guide source (URL, uploaded file, or raw text) into clean text.

const fetch = require("node-fetch");
const mammoth = require("mammoth");
const pdfParse = require("pdf-parse");

// Strip HTML tags crudely for URL-fetched pages. Good enough for most guideline pages.
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function fromUrl(url) {
  const res = await fetch(url, { redirect: "follow", timeout: 20000 });
  const ctype = (res.headers.get("content-type") || "").toLowerCase();

  if (ctype.includes("application/pdf")) {
    const buf = await res.buffer();
    const parsed = await pdfParse(buf);
    return parsed.text;
  }
  // treat everything else as HTML/text
  const html = await res.text();
  return ctype.includes("text/html") ? htmlToText(html) : html;
}

// buffer + mimetype (from an uploaded file, base64-decoded upstream)
async function fromBuffer(buffer, mimetype, filename = "") {
  const name = filename.toLowerCase();
  if (mimetype === "application/pdf" || name.endsWith(".pdf")) {
    const parsed = await pdfParse(buffer);
    return parsed.text;
  }
  if (
    mimetype.includes("wordprocessingml") ||
    name.endsWith(".docx")
  ) {
    const { value } = await mammoth.extractRawText({ buffer });
    return value;
  }
  // txt / fallback
  return buffer.toString("utf8");
}

// Cap extremely long guides so a single call can't blow the context window or budget.
// (For very long RFPs, the launch guide describes chunk-and-merge as a future upgrade.)
function capLength(text, maxChars = 60000) {
  if (!text) return "";
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

module.exports = { fromUrl, fromBuffer, capLength };
