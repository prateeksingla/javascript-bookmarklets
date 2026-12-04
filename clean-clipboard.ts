// To clean clipboard copied from MS Word
// deno run --allow-run=powershell.exe .\clean-clipboard.ts
import { parseHTML } from "npm:linkedom@0.18.5";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";

async function readWindowsClipboardHtml(): Promise<string> {
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class NativeClipboard {
  [DllImport("user32.dll", SetLastError = true)]
  static extern uint RegisterClipboardFormat(string lpszFormat);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool OpenClipboard(IntPtr hWndNewOwner);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool CloseClipboard();
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr GetClipboardData(uint uFormat);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GlobalLock(IntPtr hMem);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GlobalUnlock(IntPtr hMem);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern UIntPtr GlobalSize(IntPtr hMem);

  public static byte[] GetHtmlBytes() {
    uint fmt = RegisterClipboardFormat("HTML Format");
    if (fmt == 0 || !OpenClipboard(IntPtr.Zero)) return null;
    try {
      IntPtr hData = GetClipboardData(fmt);
      if (hData == IntPtr.Zero) return null;
      IntPtr ptr = GlobalLock(hData);
      if (ptr == IntPtr.Zero) return null;
      try {
        int size = (int)GlobalSize(hData);
        byte[] buf = new byte[size];
        Marshal.Copy(ptr, buf, 0, size);
        int len = Array.IndexOf(buf, (byte)0);
        if (len >= 0) Array.Resize(ref buf, len);
        return buf;
      } finally {
        GlobalUnlock(hData);
      }
    } finally {
      CloseClipboard();
    }
  }
}
"@
$bytes = [NativeClipboard]::GetHtmlBytes()
if ($null -ne $bytes) {
  [Console]::Out.Write([Convert]::ToBase64String($bytes))
}
`;

  const cmd = new Deno.Command("powershell.exe", {
    args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", psScript],
    stdout: "piped",
    stderr: "piped",
  });

  const { code, stdout, stderr } = await cmd.output();
  if (code !== 0) {
    throw new Error(`PowerShell clipboard read failed: ${new TextDecoder().decode(stderr)}`);
  }

  const b64 = new TextDecoder().decode(stdout).trim();
  if (!b64) return "";

  return new TextDecoder("utf-8").decode(decodeBase64(b64));
}

function extractClipboardFragment(cfHtml: string): string {
  const startMarker = "<!--StartFragment-->";
  const endMarker = "<!--EndFragment-->";
  const startIdx = cfHtml.indexOf(startMarker);
  const endIdx = cfHtml.indexOf(endMarker);

  if (startIdx !== -1 && endIdx !== -1) {
    return cfHtml.slice(startIdx + startMarker.length, endIdx);
  }

  const bodyMatch = cfHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1] : cfHtml;
}

function cleanWordHtml(rawHtml: string): string {
  let html = rawHtml
    .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?o:p[^>]*>/gi, "");

  const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
  const body = document.body;

  body.querySelectorAll("style, script, meta, link, xml, title").forEach((el) => el.remove());

  const allowedAttrs = new Set(["href", "src", "alt", "colspan", "rowspan"]);

  const elements = Array.from(body.querySelectorAll("*"));
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === "nowrap" || !allowedAttrs.has(name)) {
        el.removeAttribute(attr.name);
      }
    }

    const tag = el.tagName.toLowerCase();
    if (tag === "font" || (tag === "span" && el.attributes.length === 0)) {
      el.replaceWith(...el.childNodes);
    }
  }

  body.querySelectorAll("table").forEach((table) => {
    table.setAttribute("border", "1");
    table.setAttribute("style", "border-collapse: collapse; border: 1px solid #000000;");
  });

  body.querySelectorAll("th, td").forEach((cell) => {
    cell.setAttribute("style", "border: 1px solid #000000; padding: 4px 8px;");
  });

  body.querySelectorAll("p").forEach((p) => {
    const text = p.textContent?.replace(/\u00A0/g, "").trim() ?? "";
    if (!text && p.children.length === 0) {
      p.remove();
    }
  });

  return body.innerHTML
    .replace(/&nbsp;/g, " ")
    .replace(/\u00A0/g, " ")
    .replace(/\r?\n\s*\r?\n/g, "\n")
    .trim();
}

function buildCfHtmlBytes(htmlFragment: string): Uint8Array {
  const encoder = new TextEncoder();
  const headerTemplate =
    "Version:0.9\r\n" +
    "StartHTML:0000000000\r\n" +
    "EndHTML:0000000000\r\n" +
    "StartFragment:0000000000\r\n" +
    "EndFragment:0000000000\r\n";

  const prefix = '<html>\r\n<head><meta charset="utf-8"></head>\r\n<body>\r\n<!--StartFragment-->';
  const suffix = "<!--EndFragment-->\r\n</body>\r\n</html>";

  const startHtml = encoder.encode(headerTemplate).length;
  const startFragment = startHtml + encoder.encode(prefix).length;
  const endFragment = startFragment + encoder.encode(htmlFragment).length;
  const endHtml = endFragment + encoder.encode(suffix).length;

  const pad = (n: number) => String(n).padStart(10, "0");

  const header =
    "Version:0.9\r\n" +
    `StartHTML:${pad(startHtml)}\r\n` +
    `EndHTML:${pad(endHtml)}\r\n` +
    `StartFragment:${pad(startFragment)}\r\n` +
    `EndFragment:${pad(endFragment)}\r\n`;

  return encoder.encode(header + prefix + htmlFragment + suffix);
}

async function writeWindowsClipboardHtml(htmlFragment: string): Promise<void> {
  const cfHtmlBytes = buildCfHtmlBytes(htmlFragment);
  const b64 = encodeBase64(cfHtmlBytes);

  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$b64 = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($b64)
$stream = New-Object System.IO.MemoryStream(,$bytes)
$data = New-Object System.Windows.Forms.DataObject
$data.SetData("HTML Format", $stream)
[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
`;

  const cmd = new Deno.Command("powershell.exe", {
    args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", psScript],
    stdin: "piped",
    stderr: "piped",
  });

  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(b64));
  await writer.close();

  const { code, stderr } = await child.output();
  if (code !== 0) {
    throw new Error(`PowerShell clipboard write failed: ${new TextDecoder().decode(stderr)}`);
  }
}

if (import.meta.main) {
  const rawClipboard = await readWindowsClipboardHtml();

  if (!rawClipboard.trim()) {
    console.error("No HTML content found in the Windows clipboard.");
    Deno.exit(1);
  }

  const fragment = extractClipboardFragment(rawClipboard);
  const cleaned = cleanWordHtml(fragment);

  await writeWindowsClipboardHtml(cleaned);
  console.log("Cleaned rich text copied to clipboard.");
}
