import type { Locator, Page } from "@playwright/test";

/** What a settings section does not have room for, and the width of the column it was given */
export function measureSection(page: Page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content")!;
    const scrolledOnPurpose = (el: Element) => {
      for (let p = el.parentElement; p && p !== main; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") return true;
      }
      return false;
    };
    const pastTheCard: string[] = [];
    let column = 0;
    for (const card of main.querySelectorAll("section")) {
      const edge = card.getBoundingClientRect();
      if (edge.width === 0) continue;
      column = Math.max(column, edge.width);
      for (const el of card.querySelectorAll("button, input, select, textarea, a, p")) {
        const box = el.getBoundingClientRect();
        if (box.width > 1 && box.right > edge.right + 1 && !scrolledOnPurpose(el)) {
          pastTheCard.push(`${el.tagName} ${(el.textContent || el.getAttribute("aria-label") || "").slice(0, 40)}`);
        }
      }
    }
    return { column: Math.round(column), sideways: main.scrollWidth - main.clientWidth, pastTheCard };
  });
}

/** How much narrower a select is than its own longest option needs, in pixels */
export function missingWidth(select: Locator) {
  return select.evaluate((el: HTMLSelectElement) => {
    const natural = el.cloneNode(true) as HTMLSelectElement;
    natural.style.cssText = "position: absolute; width: max-content; max-width: none";
    el.parentElement!.append(natural);
    const needed = natural.getBoundingClientRect().width;
    natural.remove();
    return Math.max(0, Math.round(needed - el.getBoundingClientRect().width));
  });
}
