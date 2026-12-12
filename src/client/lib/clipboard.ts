import { haptic } from "./haptics";

/** Rejects on failure so callers only show Copied after a successful write. */
export async function writeClipboardText(text: string) {
  await copyText(text);
  haptic("light");
}

// iOS can promote writeText("Subject: ...") to an escaped URL. Selection copy checks URLs strictly.
function needsSelectionCopy(text: string): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  // agent-text-audit: format (browser user agent, including iPadOS in desktop mode)
  const ios = /iPhone|iPad|iPod/.test(userAgent) || (maxTouchPoints > 1 && userAgent.includes("Macintosh"));
  // A textarea would normalize carriage returns in raw files.
  return ios && /^[a-z][a-z\d+.-]*:/i.test(text) && /\s/.test(text) && !text.includes("\r");
}

async function copyText(text: string) {
  if (navigator.clipboard?.writeText && !needsSelectionCopy(text)) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const previousFocus = document.activeElement;
  const textArea = document.createElement("textarea");
  textArea.value = text;
  textArea.setAttribute("readonly", "");
  textArea.style.position = "fixed";
  textArea.style.left = "-9999px";
  textArea.style.top = "0";
  document.body.appendChild(textArea);
  try {
    textArea.focus({ preventScroll: true });
    textArea.select();
    const copied = document.execCommand("copy");
    if (!copied) throw new Error("Browser copy command returned false");
  } finally {
    document.body.removeChild(textArea);
    if (previousFocus && previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}
