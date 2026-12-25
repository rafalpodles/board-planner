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

/** How much narrower a select is than the option chosen in it needs, in pixels, at worst */
export function missingWidth(select: Locator) {
  return select.evaluate((el: HTMLSelectElement) => {
    const chosen = el.value;
    let missing = 0;
    for (const option of [...el.options]) {
      el.value = option.value;
      const natural = el.cloneNode(false) as HTMLSelectElement;
      natural.append(option.cloneNode(true));
      natural.style.cssText = "position: absolute; width: max-content; min-width: 0; max-width: none";
      el.parentElement!.append(natural);
      missing = Math.max(missing, natural.getBoundingClientRect().width - el.getBoundingClientRect().width);
      natural.remove();
    }
    el.value = chosen;
    return Math.max(0, Math.round(missing));
  });
}
